// Noise_XX_25519_AESGCM_SHA256 握手与 CipherState（与站点/桌面端 noise.ts 对齐）。
import Foundation
import CryptoKit

enum GatewayError: LocalizedError {
    case protocolError(String)
    case gatewayUnavailable(String)
    case timeout
    case notConnected
    case closed
    case http(Int)
    case rvChallengeUnsupported(String)
    case loginRequired
    case identityMismatch

    var errorDescription: String? {
        switch self {
        case .protocolError(let s): return "协议错误：\(s)"
        case .gatewayUnavailable(let s): return "网关连接失败：\(s)"
        case .timeout: return "请求超时"
        case .notConnected: return "网关尚未连接"
        case .closed: return "网关连接已断开"
        case .http(let status): return "请求失败（HTTP \(status)）"
        case .rvChallengeUnsupported: return "云端会话要求恢复挑战（RV challenge），当前移动端暂不支持"
        case .loginRequired: return "登录已失效，请重新登录"
        case .identityMismatch: return "登录身份与已绑定身份不一致，已暂停访问"
        }
    }
}

final class CipherState {
    private var key: SymmetricKey?
    private var n: UInt64 = 0

    init(key: Data? = nil) {
        if let key, !key.isEmpty { self.key = SymmetricKey(data: key) }
    }

    private func nonce() -> AES.GCM.Nonce {
        var iv = Data([0, 0, 0, 0])
        var be = n.bigEndian
        withUnsafeBytes(of: &be) { iv.append(contentsOf: $0) }
        return try! AES.GCM.Nonce(data: iv)
    }

    func encrypt(ad: Data, pt: Data) throws -> Data {
        guard let key else { return pt }
        let sealed = try AES.GCM.seal(pt, using: key, nonce: nonce(), authenticating: ad)
        n &+= 1
        return sealed.ciphertext + sealed.tag
    }

    func decrypt(ad: Data, ct: Data) throws -> Data {
        guard let key else { return ct }
        guard ct.count >= 16 else { throw GatewayError.protocolError("ciphertext too short") }
        let body = ct.prefix(ct.count - 16)
        let tag = ct.suffix(16)
        let box = try AES.GCM.SealedBox(nonce: nonce(), ciphertext: body, tag: tag)
        let pt = try AES.GCM.open(box, using: key, authenticating: ad)
        n &+= 1
        return pt
    }
}

final class NoiseXX {
    private var ck = Data(count: 32)
    private var h = Data(count: 32)
    private var cipher = CipherState()
    private var e: Curve25519.KeyAgreement.PrivateKey?
    private var re: Data?
    private(set) var serverStaticPub: Data?

    private func sha256(_ d: Data) -> Data { Data(SHA256.hash(data: d)) }
    private func hmac(_ key: Data, _ d: Data) -> Data {
        let mac = HMAC<SHA256>.authenticationCode(for: d, using: SymmetricKey(data: key))
        return Data(mac)
    }
    private func hkdf2(_ ck: Data, _ ikm: Data) -> (Data, Data) {
        let temp = hmac(ck, ikm)
        let a = hmac(temp, Data([1]))
        let l = hmac(temp, a + Data([2]))
        return (a, l)
    }
    private func mixHash(_ d: Data) { h = sha256(h + d) }
    private func mixKey(_ ikm: Data) {
        let (newCk, key) = hkdf2(ck, ikm)
        ck = newCk
        cipher = CipherState(key: key)
    }
    private func encryptAndHash(_ pt: Data) throws -> Data {
        let ct = try cipher.encrypt(ad: h, pt: pt)
        mixHash(ct)
        return ct
    }
    private func decryptAndHash(_ ct: Data) throws -> Data {
        let pt = try cipher.decrypt(ad: h, ct: ct)
        mixHash(ct)
        return pt
    }

    init() {
        var pad = Data(count: 32)
        let name = Data("Noise_XX_25519_AESGCM_SHA256".utf8)
        pad.replaceSubrange(0..<name.count, with: name)
        ck = pad
        h = sha256(pad)
    }

    private func genKey() -> Curve25519.KeyAgreement.PrivateKey { Curve25519.KeyAgreement.PrivateKey() }
    private func x25519(_ kp: Curve25519.KeyAgreement.PrivateKey, _ peer: Data) throws -> Data {
        let pub = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: peer)
        let secret = try kp.sharedSecretFromKeyAgreement(with: pub)
        return secret.withUnsafeBytes { Data($0) }
    }

    func writeMessage1(payload: Data) throws -> Data {
        let k = genKey()
        e = k
        let pub = k.publicKey.rawRepresentation
        mixHash(pub)
        return pub + (try encryptAndHash(payload))
    }

    func readMessage2(_ msg: Data) throws -> Data {
        guard let e else { throw GatewayError.protocolError("noise state") }
        guard msg.count >= 96 else { throw GatewayError.protocolError("NOISE_MSG2_TOO_SHORT") }
        let re = msg.subdata(in: 0..<32)
        mixHash(re)
        self.re = re
        mixKey(try x25519(e, re))
        let sPub = try decryptAndHash(msg.subdata(in: 32..<80))
        serverStaticPub = sPub
        mixKey(try x25519(e, sPub))
        return try decryptAndHash(msg.subdata(in: 80..<msg.count))
    }

    func writeMessage3(payload: Data) throws -> Data {
        guard let re else { throw GatewayError.protocolError("noise state") }
        let f = genKey()
        let sCt = try encryptAndHash(f.publicKey.rawRepresentation)
        mixKey(try x25519(f, re))
        let pCt = try encryptAndHash(payload)
        return sCt + pCt
    }

    func split() -> (send: CipherState, recv: CipherState) {
        let (k1, k2) = hkdf2(ck, Data())
        return (CipherState(key: k1), CipherState(key: k2))
    }
}

func parseRvChallenge(_ payload: Data) -> String? {
    guard let fields = try? Proto.fields(payload) else { return nil }
    var attLen = 0, nonceLen = 0, proofLen = 0, state = 0
    for f in fields {
        if f.num == 1, let d = f.data { attLen = d.count }
        if f.num == 2, let v = f.val { state = Int(v) }
        if f.num == 3, let d = f.data { nonceLen = d.count }
        if f.num == 4, let d = f.data { proofLen = d.count }
    }
    guard attLen > 0, nonceLen == 32 else { return nil }
    if state == 1 { return "unprovisioned" }
    if state == 2, proofLen == 32 { return "provisioned" }
    return nil
}
