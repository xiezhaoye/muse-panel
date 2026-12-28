# Muse Panel

**简体中文** · [English](README.en.md)

**在一个窗口里同时使用多个 Muse 账号。**

Muse Panel 1.0.0 是原生 macOS 应用（SwiftUI + AppKit + WebKit），把多个 [muse.ai](https://muse.ai) 账号并排放在同一个窗口里：每个账号一列、登录各自独立，支持分组、轻量聊天 / 官方网页双模式、额度、审批、附件和引用。

**[下载 macOS 版](https://musepanel.xiezhaoye.site)** · **[GitHub Releases](https://github.com/xiezhaoye/muse-panel/releases/latest)** · **[反馈问题](https://github.com/xiezhaoye/muse-panel/issues)**

> Muse Panel 是个人开发的第三方工具，与 Meta 及 Muse 官方无关，也未获得其认可或背书。

---

## 1.0.0 更新：原生重写，正式接替 Electron 版

- **全新原生版本**：SwiftUI + AppKit + WebKit 重写；安装包从约 113MB 降到约 3MB，启动与切组更快。
- **轻量聊天 + 官方网页双模式**：轻量列直连网关，不加载账号网页；需要时单列内切到官方网页登录/核验/审批/复杂页面，Web 与轻量切换立即释放/重建网页。
- **账号与分组**：多账号并排、侧栏分组（新建/改名/拖动排序/调宽/收起）、列宽/改名/备注/工作休眠/删除；设置→操作新增「全部工作」「全部休眠」。
- **聊天体验**：拖拽/粘贴文件和图片为附件（图片缩略图、文件卡片、多附件自动换行）、右键引用为悬浮引用卡片、输入框 Enter 发送 / Shift+Enter 换行与长文本滚轮、HTML 卡片/链接在默认浏览器打开、Markdown 标题/列表/引用/表格/代码块渲染。
- **额度**：账号标题右侧显示额外额度短文案（如 `310亿`）；周额度一行显示「周额度剩余 / 重置时间+刷新 / 已使用」；进度条按剩余比例分色（≥50% 绿、30–50% 橙、10–30% 红、<10% 深红）。
- **审批与操作**：设置→操作页提供自动审批开关（默认关闭；优先点击「总是允许此站点」，无此项回退「允许一次」）、Web 模式一键切换为轻量、全部工作、全部休眠。
- **性能与内存**：三级缓存（当前组活跃 / 最近 4 组保留界面 / 其余已核验账号保留连接与近期消息）、启动后渐进预热（休眠不预热、不主动唤醒远端 VM）、滚动去重、草稿 600ms 防抖后台落盘、Web 页面独立回收；切组渲染目标 < 100ms。
- **旧 Electron / 轻量版冻结**：之前的 Electron 版本保留为旧版存档（最后发布 v0.3.7），不再继续更新；1.0.0 起为 Native 原生版本。

## 数据与隐私

- 设置和账号清单保存在 `~/Library/Application Support/Muse Panel Native`；每个账号使用独立持久 WebKit 分区保存登录态。
- 不读取旧版 Electron 版的数据/Cookie；不导出凭据；应用不收集任何使用数据。
- 邮件/桥同步为可选功能（需手动配置桥 alias，SSH+token 推送登录态），普通使用无需配置。

## 下载与安装

在 [下载页](https://musepanel.xiezhaoye.site) 或 [GitHub Releases](https://github.com/xiezhaoye/muse-panel/releases/latest) 下载最新的 `.dmg`。目前提供 Apple 芯片（M1 及更新）的 Mac 版本，要求 macOS 14+。

安装包未经 Apple 公证，首次打开会被 macOS 拦截：把 Muse Panel 拖进「应用程序」后，在 Finder 里**右键 → 打开**，或到 **系统设置 → 隐私与安全性** 点 **仍要打开**。也可以在终端执行：

```bash
xattr -dr com.apple.quarantine "/Applications/Muse Panel.app"
```

## 常见问题

**需要另外购买 Muse 服务吗？**  
Muse Panel 免费、MIT 开源。你需要自己的 Muse 账号，额度和收费仍由 Muse 决定。

**自动审批会默认开启吗？**  
不会，默认关闭；需要时在「设置 → 操作」手动开启。开启后会优先永久允许（总是允许此站点），没有该项时回退允许一次。

## 许可证

[MIT](LICENSE)
