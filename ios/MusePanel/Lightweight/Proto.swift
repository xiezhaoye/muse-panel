// 轻量网关协议最小 protobuf 编解码（与桌面端 src/main/chat/lightweight/proto.ts 对齐）。
import Foundation

enum Proto {
    static func varint(_ n: UInt64) -> Data {
        var v = n
        var out = Data()
        while v > 0x7f {
            out.append(UInt8((v & 0x7f) | 0x80))
            v >>= 7
        }
        out.append(UInt8(v))
        return out
    }
    private static func tag(_ num: Int, _ wire: Int) -> Data { varint(UInt64((num << 3) | wire)) }
    static func fVarint(_ num: Int, _ v: UInt64) -> Data { tag(num, 0) + varint(v) }
    static func fBytes(_ num: Int, _ b: Data) -> Data { tag(num, 2) + varint(UInt64(b.count)) + b }
    static func fStr(_ num: Int, _ s: String) -> Data { fBytes(num, Data(s.utf8)) }

    struct Field {
        let num: Int
        let wire: Int
        let val: UInt64?
        let data: Data?
    }

    static func readVarint(_ buf: Data, _ pos: inout Int) throws -> UInt64 {
        var n: UInt64 = 0
        var shift: UInt64 = 0
        let base = buf.startIndex
        while true {
            guard pos < buf.count else { throw GatewayError.protocolError("EOF in varint") }
            let b = buf[base + pos]
            pos += 1
            n |= UInt64(b & 0x7f) << shift
            if b & 0x80 == 0 { return n }
            shift += 7
            if shift > 70 { throw GatewayError.protocolError("varint too long") }
        }
    }

    static func fields(_ buf: Data) throws -> [Field] {
        var out: [Field] = []
        var pos = 0
        let base = buf.startIndex
        while pos < buf.count {
            let t = Int(try readVarint(buf, &pos))
            let num = t >> 3
            let wire = t & 7
            if wire == 0 {
                out.append(Field(num: num, wire: wire, val: try readVarint(buf, &pos), data: nil))
            } else if wire == 2 {
                let len = Int(try readVarint(buf, &pos))
                guard pos + len <= buf.count else { throw GatewayError.protocolError("EOF in bytes field") }
                let d = buf.subdata(in: (base + pos)..<(base + pos + len))
                pos += len
                out.append(Field(num: num, wire: wire, val: nil, data: d))
            } else if wire == 5 {
                guard pos + 4 <= buf.count else { throw GatewayError.protocolError("EOF in fixed32") }
                out.append(Field(num: num, wire: wire, val: nil, data: buf.subdata(in: (base + pos)..<(base + pos + 4))))
                pos += 4
            } else if wire == 1 {
                guard pos + 8 <= buf.count else { throw GatewayError.protocolError("EOF in fixed64") }
                out.append(Field(num: num, wire: wire, val: nil, data: buf.subdata(in: (base + pos)..<(base + pos + 8))))
                pos += 8
            } else {
                throw GatewayError.protocolError("bad wire type \(wire)")
            }
        }
        return out
    }
    static func gf(_ fields: [Field], _ num: Int) -> Field? { fields.first { $0.num == num } }

    // MARK: 应用层 HTTP over Noise
    static func encodeAppRequest(verb: String, path: String, headers: [(String, String)], body: Data?, endBody: Bool = true) -> Data {
        var out = fStr(1, verb) + fStr(2, path)
        for (k, v) in headers {
            out += fBytes(3, fStr(1, k) + fStr(2, v))
        }
        if let body, !body.isEmpty { out += fBytes(4, body) }
        if endBody { out += fVarint(5, 1) }
        return out
    }
    static func encodeServiceRequest(streamId: Int, appReq: Data) -> Data {
        let frame = fVarint(1, UInt64(streamId)) + fBytes(2, appReq)
        return fBytes(2, frame)
    }
    static func encodeServiceReset(streamId: Int, code: Int = 1, reason: String = "") -> Data {
        let reset = fVarint(1, UInt64(code)) + (reason.isEmpty ? Data() : fStr(2, reason))
        let frame = fVarint(1, UInt64(streamId)) + fBytes(5, reset)
        return fBytes(2, frame)
    }

    static let chunkSize = 65489
    static func encodeNoiseChunkFrames(chunkId: UInt64, payload: Data) -> [Data] {
        let total = max(1, (payload.count + chunkSize - 1) / chunkSize)
        var out: [Data] = []
        out.reserveCapacity(total)
        let base = payload.startIndex
        for i in 0..<total {
            let start = i * chunkSize
            let end = min(start + chunkSize, payload.count)
           let part = payload.subdata(in: (base + start)..<(base + end))
            out.append(fVarint(1, chunkId) + fVarint(2, UInt64(i)) + fVarint(3, UInt64(total)) + fBytes(4, part))
        }
        return out
    }

    struct NoiseFrame { let chunkId: UInt64; let index: Int; let total: Int; let payload: Data }
    static func decodeNoiseTransportFrame(_ buf: Data) throws -> NoiseFrame {
        let f = try fields(buf)
        let chunkId = gf(f, 1)?.val ?? 0
        let index = Int(gf(f, 2)?.val ?? 0)
        let total = max(1, Int(gf(f, 3)?.val ?? 1))
        let payload = gf(f, 4)?.data ?? Data()
        return NoiseFrame(chunkId: chunkId, index: index, total: total, payload: payload)
    }

    enum ServiceFrame {
        case response(streamId: Int, status: Int, headers: [(String, String)], inline: Data, endBody: Bool)
        case bodyChunk(streamId: Int, data: Data, endBody: Bool)
        case reset(streamId: Int, code: Int, reason: String)
    }

    static func decodeServiceResponse(_ buf: Data) throws -> ServiceFrame? {
        let sf = try fields(buf)
        guard let frameBytes = gf(sf, 1)?.data else { return nil }
        let ff = try fields(frameBytes)
        let streamId = Int(gf(ff, 1)?.val ?? 0)
        if let resp = gf(ff, 3)?.data {
            let rf = try fields(resp)
            let status = Int(gf(rf, 1)?.val ?? 0)
            var headers: [(String, String)] = []
            for f in rf where f.num == 2 {
                guard let hd = f.data else { continue }
                let hf = try fields(hd)
                let k = String(decoding: gf(hf, 1)?.data ?? Data(), as: UTF8.self)
                let v = String(decoding: gf(hf, 2)?.data ?? Data(), as: UTF8.self)
                headers.append((k, v))
            }
            let inline = gf(rf, 3)?.data ?? Data()
            let endBody = (gf(rf, 4)?.val ?? 0) != 0
            return .response(streamId: streamId, status: status, headers: headers, inline: inline, endBody: endBody)
        }
        if let body = gf(ff, 4)?.data {
            let bf = try fields(body)
            let data = gf(bf, 1)?.data ?? Data()
            let endBody = (gf(bf, 2)?.val ?? 0) != 0
            return .bodyChunk(streamId: streamId, data: data, endBody: endBody)
        }
        if let reset = gf(ff, 5)?.data {
            let rf = try fields(reset)
            let code = Int(gf(rf, 1)?.val ?? 0)
            let reason = String(decoding: gf(rf, 2)?.data ?? Data(), as: UTF8.self)
            return .reset(streamId: streamId, code: code, reason: reason)
        }
        return nil
    }
}
