// Finance Hub.app: a Mac window around the local dashboard.
//
// `fh app` (and `fh install`) compiles this file into ~/Applications/Finance
// Hub.app and writes where node, fh.js and the data live into its Info.plist.
// Opening the app starts `fh serve` on 127.0.0.1 unless one is already
// running, shows the dashboard, and stops the server it started on quit.
//
// `FinanceHub --make-icon <dir.iconset>` draws the app icon instead.

import AppKit
import WebKit

struct Config {
  let node: String
  let bin: String
  let repo: String
  let dataDir: String?
  let port: Int
  let log: String

  static func load() -> Config {
    let info = Bundle.main.infoDictionary ?? [:]
    func value(_ key: String) -> String? {
      guard let s = info[key] as? String, !s.isEmpty else { return nil }
      return s
    }
    return Config(
      node: value("FHNode") ?? "/opt/homebrew/bin/node",
      bin: value("FHBin") ?? "",
      repo: value("FHRepo") ?? NSHomeDirectory(),
      dataDir: value("FHDataDir"),
      port: Int(value("FHPort") ?? "") ?? 5202,
      log: value("FHLog") ?? NSHomeDirectory() + "/Library/Logs/finance-hub-app.log"
    )
  }

  var home: URL { URL(string: "http://127.0.0.1:\(port)/")! }
}

/// Is our server answering? Anything else on the port doesn't count.
func serverReady(_ port: Int) async -> Bool {
  var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/api/health")!)
  request.timeoutInterval = 1
  request.cachePolicy = .reloadIgnoringLocalCacheData
  guard let (data, response) = try? await URLSession.shared.data(for: request),
    (response as? HTTPURLResponse)?.statusCode == 200
  else { return false }
  return String(decoding: data, as: UTF8.self).contains("\"ok\":true")
}

func isLocal(_ url: URL) -> Bool {
  ["127.0.0.1", "localhost"].contains(url.host ?? "")
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
  let config = Config.load()
  var window: NSWindow!
  var webView: WKWebView!
  var server: Process?
  var popups: [NSWindow] = []
  var showingMessage = false

  func applicationDidFinishLaunching(_ notification: Notification) {
    buildMenu()
    // The title bar is see-through and the page runs to the top edge, so the window reads as one surface.
    // The page keeps the strip under the traffic lights clear (--titlebar) and a drag strip moves the window.
    window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1280, height: 860),
      styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
      backing: .buffered, defer: false)
    window.title = "Finance Hub"
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.titlebarSeparatorStyle = .none
    window.minSize = NSSize(width: 380, height: 480)
    window.tabbingMode = .disallowed
    window.backgroundColor = NSColor(srgbRed: 0x0e / 255, green: 0x10 / 255, blue: 0x13 / 255, alpha: 1)
    let titlebar = max(28, window.frame.height - window.contentLayoutRect.height)

    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .default()
    // Tell the page it is inside the app, so it can drop the page scroll bar and leave room for the title bar.
    configuration.userContentController.addUserScript(
      WKUserScript(
        source: "document.documentElement.dataset.shell = 'mac';"
          + "document.documentElement.style.setProperty('--titlebar', '\(Int(titlebar))px');",
        injectionTime: .atDocumentStart, forMainFrameOnly: true))
    webView = WKWebView(frame: .zero, configuration: configuration)
    webView.navigationDelegate = self
    webView.uiDelegate = self
    webView.allowsBackForwardNavigationGestures = true
    webView.allowsMagnification = true

    // A plain view holds the page so the window's rounded corners clip it.
    let content = NSView(frame: NSRect(origin: .zero, size: window.frame.size))
    content.wantsLayer = true
    webView.frame = content.bounds
    webView.autoresizingMask = [.width, .height]
    content.addSubview(webView)
    let drag = TitlebarDrag(frame: NSRect(x: 0, y: content.bounds.height - titlebar, width: content.bounds.width, height: titlebar))
    drag.autoresizingMask = [.width, .minYMargin]
    content.addSubview(drag)
    window.contentView = content
    window.center()
    window.setFrameAutosaveName("FinanceHubMain")
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)

    showMessage("Starting Finance Hub…", nil)
    Task { await start() }
  }

  func start() async {
    if await serverReady(config.port) {
      openHome()
      return
    }
    if server?.isRunning != true {
      do {
        try launchServer()
      } catch {
        showMessage("Couldn't start Finance Hub", "\(error.localizedDescription). The log is at \(config.log).")
        return
      }
    }
    for _ in 0..<120 {
      if await serverReady(config.port) {
        openHome()
        return
      }
      if let s = server, !s.isRunning { break }
      try? await Task.sleep(nanoseconds: 250_000_000)
    }
    showMessage(
      "Finance Hub didn't start",
      "The details are in \(config.log). If another program is using port \(config.port), quit it, then press ⌘R.")
  }

  func launchServer() throws {
    let fm = FileManager.default
    let logURL = URL(fileURLWithPath: config.log)
    try fm.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    // Keep the log small: start over once it passes a megabyte.
    let size = (try? fm.attributesOfItem(atPath: config.log)[.size] as? Int) ?? 0
    if size > 1_000_000 || !fm.fileExists(atPath: config.log) {
      fm.createFile(atPath: config.log, contents: nil, attributes: [.posixPermissions: 0o600])
    }
    let log = try FileHandle(forWritingTo: logURL)
    log.seekToEndOfFile()
    log.write(Data("\n--- \(Date()) starting fh serve\n".utf8))

    let process = Process()
    process.executableURL = URL(fileURLWithPath: config.node)
    process.arguments = [config.bin, "serve", "--port", String(config.port)]
    process.currentDirectoryURL = URL(fileURLWithPath: config.repo)
    var env = ProcessInfo.processInfo.environment
    env["PATH"] = (config.node as NSString).deletingLastPathComponent + ":/usr/bin:/bin:/usr/sbin:/sbin"
    if let dataDir = config.dataDir { env["FH_DATA_DIR"] = dataDir }
    process.environment = env
    process.standardOutput = log
    process.standardError = log
    try process.run()
    server = process
  }

  func openHome() {
    showingMessage = false
    webView.load(URLRequest(url: config.home))
  }

  func showMessage(_ title: String, _ detail: String?) {
    showingMessage = true
    func esc(_ s: String) -> String {
      s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
    }
    let html = """
      <!doctype html><meta charset="utf-8"><style>
      body{margin:0;height:100vh;display:grid;place-items:center;background:#0e1013;color:#e9eaee;
      font:14px -apple-system,system-ui,sans-serif;-webkit-user-select:text}
      h1{font-size:17px;font-weight:600;text-align:center;margin:0 0 8px}
      p{max-width:34em;text-align:center;color:#99a0ac;line-height:1.5;margin:0 auto}
      </style><div><h1>\(esc(title))</h1>\(detail.map { "<p>\(esc($0))</p>" } ?? "")</div>
      """
    webView.loadHTMLString(html, baseURL: nil)
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

  func applicationWillTerminate(_ notification: Notification) {
    // Stop only the server this app started; one run from a terminal stays.
    if let s = server, s.isRunning {
      s.terminate()
      s.waitUntilExit()
    }
  }

  // MARK: Navigation

  func webView(
    _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
  ) {
    // Popups (a bank's sign-in during linking) go wherever they need to.
    guard webView === self.webView, action.targetFrame?.isMainFrame ?? true, let url = action.request.url else {
      decisionHandler(.allow)
      return
    }
    if isLocal(url) || url.scheme == "about" || url.scheme == "data" {
      decisionHandler(.allow)
      return
    }
    // Any other site opens in the default browser, never in this window.
    if ["http", "https", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
    decisionHandler(.cancel)
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    guard webView === self.webView, !showingMessage else { return }
    if (error as NSError).code == NSURLErrorCancelled { return }
    showMessage("Finance Hub isn't answering", "Press ⌘R to try again. The log is at \(config.log).")
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    webView.reload()
  }

  // MARK: Windows and dialogs the page asks for

  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for action: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    popups.removeAll { !$0.isVisible }
    let popup = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 520, height: 720),
      styleMask: [.titled, .closable, .resizable, .miniaturizable],
      backing: .buffered, defer: false)
    popup.isReleasedWhenClosed = false
    popup.title = "Finance Hub"
    let child = WKWebView(frame: .zero, configuration: configuration)
    child.uiDelegate = self
    popup.contentView = child
    popup.center()
    popup.makeKeyAndOrderFront(nil)
    popups.append(popup)
    return child
  }

  func webViewDidClose(_ webView: WKWebView) {
    guard let w = webView.window, w !== window else { return }
    w.close()
    popups.removeAll { $0 === w }
  }

  func webView(
    _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void
  ) {
    let alert = NSAlert()
    alert.messageText = message
    alert.addButton(withTitle: "OK")
    alert.beginSheetModal(for: webView.window ?? window) { _ in completionHandler() }
  }

  func webView(
    _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void
  ) {
    let alert = NSAlert()
    alert.messageText = message
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancel")
    alert.beginSheetModal(for: webView.window ?? window) { completionHandler($0 == .alertFirstButtonReturn) }
  }

  func webView(
    _ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void
  ) {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.canChooseDirectories = false
    panel.beginSheetModal(for: webView.window ?? window) { completionHandler($0 == .OK ? panel.urls : nil) }
  }

  // MARK: Menu

  @objc func reloadPage(_ sender: Any?) {
    if showingMessage {
      showMessage("Starting Finance Hub…", nil)
      Task { await start() }
    } else {
      webView.reload()
    }
  }

  @objc func goBack(_ sender: Any?) { webView.goBack() }
  @objc func goForward(_ sender: Any?) { webView.goForward() }
  @objc func actualSize(_ sender: Any?) { webView.pageZoom = 1 }
  @objc func zoomIn(_ sender: Any?) { webView.pageZoom = min(webView.pageZoom + 0.1, 3) }
  @objc func zoomOut(_ sender: Any?) { webView.pageZoom = max(webView.pageZoom - 0.1, 0.5) }

  @objc func openInBrowser(_ sender: Any?) {
    let url = webView.url.flatMap { isLocal($0) ? $0 : nil } ?? config.home
    NSWorkspace.shared.open(url)
  }

  func buildMenu() {
    let bar = NSMenu()
    func menu(_ title: String, _ items: [NSMenuItem]) -> NSMenu {
      let m = NSMenu(title: title)
      for i in items { m.addItem(i) }
      let top = NSMenuItem()
      top.submenu = m
      bar.addItem(top)
      return m
    }
    func item(_ title: String, _ action: Selector?, _ key: String = "", _ mods: NSEvent.ModifierFlags = .command)
      -> NSMenuItem
    {
      let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
      i.keyEquivalentModifierMask = mods
      return i
    }
    _ = menu("Finance Hub", [
      item("About Finance Hub", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
      .separator(),
      item("Hide Finance Hub", #selector(NSApplication.hide(_:)), "h"),
      item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
      item("Show All", #selector(NSApplication.unhideAllApplications(_:))),
      .separator(),
      item("Quit Finance Hub", #selector(NSApplication.terminate(_:)), "q"),
    ])
    _ = menu("Edit", [
      item("Undo", Selector(("undo:")), "z"),
      item("Redo", Selector(("redo:")), "z", [.command, .shift]),
      .separator(),
      item("Cut", #selector(NSText.cut(_:)), "x"),
      item("Copy", #selector(NSText.copy(_:)), "c"),
      item("Paste", #selector(NSText.paste(_:)), "v"),
      item("Select All", #selector(NSText.selectAll(_:)), "a"),
    ])
    _ = menu("View", [
      item("Reload", #selector(reloadPage(_:)), "r"),
      item("Back", #selector(goBack(_:)), "["),
      item("Forward", #selector(goForward(_:)), "]"),
      .separator(),
      item("Actual Size", #selector(actualSize(_:)), "0"),
      item("Zoom In", #selector(zoomIn(_:)), "="),
      item("Zoom Out", #selector(zoomOut(_:)), "-"),
      .separator(),
      item("Open in Browser", #selector(openInBrowser(_:)), "o", [.command, .option]),
    ])
    let windowMenu = menu("Window", [
      item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
      item("Zoom", #selector(NSWindow.performZoom(_:))),
      item("Close", #selector(NSWindow.performClose(_:)), "w"),
    ])
    NSApp.mainMenu = bar
    NSApp.windowsMenu = windowMenu
  }
}

// MARK: Icon

/// The app icon. `glyphOnly` draws just the bars on a clear 1024 canvas: the foreground layer of the
/// macOS 26 icon (AppIcon.icon), where the system draws the shape, glass, dark and tinted looks itself.
func drawIcon(_ size: CGFloat, glyphOnly: Bool = false) {
  // The macOS icon grid: an 824-point body centered on a 1024 canvas (the whole canvas for a layer).
  let inset = glyphOnly ? 0 : size * 100 / 1024
  let body = NSRect(x: inset, y: inset, width: size - 2 * inset, height: size - 2 * inset)
  let radius = body.width * 0.225
  let shape = NSBezierPath(roundedRect: body, xRadius: radius, yRadius: radius)
  if !glyphOnly { drawIconBody(size, shape) }
  drawIconBars(body)
}

func drawIconBody(_ size: CGFloat, _ shape: NSBezierPath) {
  NSGraphicsContext.saveGraphicsState()
  let shadow = NSShadow()
  shadow.shadowColor = NSColor.black.withAlphaComponent(0.3)
  shadow.shadowBlurRadius = size * 0.02
  shadow.shadowOffset = NSSize(width: 0, height: -size * 0.008)
  shadow.set()
  NSColor(srgbRed: 0x0e / 255, green: 0x10 / 255, blue: 0x13 / 255, alpha: 1).setFill()
  shape.fill()
  NSGraphicsContext.restoreGraphicsState()
  NSGradient(
    starting: NSColor(srgbRed: 0x0e / 255, green: 0x10 / 255, blue: 0x13 / 255, alpha: 1),
    ending: NSColor(srgbRed: 0x1c / 255, green: 0x20 / 255, blue: 0x27 / 255, alpha: 1))!
    .draw(in: shape, angle: 90)
}

func drawIconBars(_ body: NSRect) {
  // Four bars on a baseline, the last one in the accent: a ledger going up.
  let accent = NSColor(srgbRed: 0x5a / 255, green: 0xd1 / 255, blue: 0xb3 / 255, alpha: 1)
  let w = body.width
  let barWidth = w * 0.12
  let gap = w * 0.065
  let heights: [CGFloat] = [0.26, 0.38, 0.32, 0.54]
  let total = barWidth * 4 + gap * 3
  var x = body.minX + (w - total) / 2
  let base = body.minY + w * 0.22
  for (i, h) in heights.enumerated() {
    let bar = NSRect(x: x, y: base, width: barWidth, height: w * h)
    (i == heights.count - 1 ? accent : accent.withAlphaComponent(0.4)).setFill()
    NSBezierPath(roundedRect: bar, xRadius: barWidth * 0.28, yRadius: barWidth * 0.28).fill()
    x += barWidth + gap
  }
  NSColor(srgbRed: 0x99 / 255, green: 0xa0 / 255, blue: 0xac / 255, alpha: 0.5).setFill()
  NSBezierPath(
    roundedRect: NSRect(x: body.minX + (w - total) / 2 - gap * 0.5, y: base - w * 0.06, width: total + gap, height: w * 0.022),
    xRadius: w * 0.011, yRadius: w * 0.011
  ).fill()
}

func makeIcon(_ dir: String) -> Int32 {
  let sizes: [(String, Int)] = [
    ("16x16", 16), ("16x16@2x", 32), ("32x32", 32), ("32x32@2x", 64), ("128x128", 128),
    ("128x128@2x", 256), ("256x256", 256), ("256x256@2x", 512), ("512x512", 512), ("512x512@2x", 1024),
  ]
  do {
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    for (name, px) in sizes {
      guard
        let rep = NSBitmapImageRep(
          bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
          hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
      else { return 1 }
      NSGraphicsContext.saveGraphicsState()
      NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
      drawIcon(CGFloat(px))
      NSGraphicsContext.restoreGraphicsState()
      guard let png = rep.representation(using: .png, properties: [:]) else { return 1 }
      try png.write(to: URL(fileURLWithPath: "\(dir)/icon_\(name).png"))
    }
    return 0
  } catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    return 1
  }
}

/// The foreground layer of AppIcon.icon: the bars alone, 1024 points square.
func makeIconLayer(_ path: String) -> Int32 {
  guard
    let rep = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 1024, bitsPerSample: 8, samplesPerPixel: 4,
      hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
  else { return 1 }
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  drawIcon(1024, glyphOnly: true)
  NSGraphicsContext.restoreGraphicsState()
  guard let png = rep.representation(using: .png, properties: [:]) else { return 1 }
  do {
    try png.write(to: URL(fileURLWithPath: path))
    return 0
  } catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    return 1
  }
}

// MARK: Main

let args = CommandLine.arguments
if args.count >= 3 && args[1] == "--make-icon" {
  exit(makeIcon(args[2]))
}
if args.count >= 3 && args[1] == "--make-icon-layer" {
  exit(makeIconLayer(args[2]))
}

let app = NSApplication.shared
let delegate = MainActor.assumeIsolated { AppDelegate() }
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()

/// The see-through title bar's strip: drags the window, and a double-click zooms or minimizes it as System Settings says.
final class TitlebarDrag: NSView {
  override func mouseDown(with event: NSEvent) {
    if event.clickCount == 2 {
      switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
      case "Minimize": window?.performMiniaturize(nil)
      case "None": break
      default: window?.performZoom(nil)
      }
      return
    }
    window?.performDrag(with: event)
  }
}
