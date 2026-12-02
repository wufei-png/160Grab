# 浏览器启动方式与会话复用

160Grab 由 Playwright 启动浏览器。默认使用随 Playwright 安装的 Chromium 和项目专用的持久配置目录。用户在该浏览器内完成登录，同一目录可供同一浏览器渠道后续使用。配置 `browser.launch_persistent_context: false` 会为本次运行创建临时上下文。[启动实现](../src/grab/browser/playwright_client.py)

| 使用目的 | 项目配置或入口 |
| --- | --- |
| 使用随应用安装的浏览器 | `browser.channel: chromium` |
| 使用本机已安装的 Chrome 或 Edge | 分别设置 `chrome` 或 `msedge`，为所选渠道创建独立配置目录 |
| 保留登录会话 | 启用持久上下文，使用 160Grab 的专用 profile |

CDP 是 Chrome DevTools Protocol。Playwright 的 `connect_over_cdp()` 可连接已开启调试的 Chromium 系浏览器，主要用于需要观察既有会话的调试。官方文档标明，此连接能支持的 Playwright 能力少于原生协议连接。160Grab 的运行入口采用上表所列的启动方式。[Playwright BrowserType 文档](https://playwright.dev/python/docs/api/class-browsertype#browser-type-connect-over-cdp)
