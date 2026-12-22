import AppKit
import Foundation
import UniformTypeIdentifiers
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var spinner: NSProgressIndicator!
    private var serverProcess: Process?
    private var serverLogHandle: FileHandle?
    private var serverLogURL: URL?
    private let serviceURL = URL(string: "http://127.0.0.1:8765/")!
    private let stateDirectoryKey = "CoursepathStateDirectory"
    private let materialsDirectoryKey = "CoursepathMaterialsDirectory"

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        configureMainMenu()
        configureWindow()
        configureDockIcon()
        connectToCoursepath()
        // Keep an already-installed extension folder in step with this build.
        if let installed = installedBridgeExtensionURL(),
           FileManager.default.fileExists(atPath: installed.path) {
            _ = try? installBridgeExtension()
        }
        NSApp.activate(ignoringOtherApps: true)
    }

    private func configureMainMenu() {
        let mainMenu = NSMenu()

        let applicationItem = NSMenuItem()
        let applicationMenu = NSMenu(title: "Coursepath")
        applicationMenu.addItem(withTitle: "About Coursepath", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        applicationMenu.addItem(withTitle: "Storage Locations…", action: #selector(openStorageLocations(_:)), keyEquivalent: ",")
        applicationMenu.addItem(NSMenuItem.separator())
        applicationMenu.addItem(withTitle: "Hide Coursepath", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = applicationMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        applicationMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        applicationMenu.addItem(NSMenuItem.separator())
        applicationMenu.addItem(withTitle: "Quit Coursepath", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        applicationItem.submenu = applicationMenu
        mainMenu.addItem(applicationItem)

        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Paste and Match Style", action: #selector(NSTextView.pasteAsPlainText(_:)), keyEquivalent: "v").keyEquivalentModifierMask = [.command, .option, .shift]
        editMenu.addItem(withTitle: "Delete", action: #selector(NSText.delete(_:)), keyEquivalent: "")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        viewMenu.addItem(withTitle: "Search Library…", action: #selector(searchLibrary(_:)), keyEquivalent: "k")
        viewMenu.addItem(withTitle: "Find…", action: #selector(findInPage(_:)), keyEquivalent: "f")
        viewMenu.addItem(NSMenuItem.separator())
        viewMenu.addItem(withTitle: "Back", action: #selector(previousView(_:)), keyEquivalent: "[")
        viewMenu.addItem(withTitle: "Forward", action: #selector(nextView(_:)), keyEquivalent: "]")
        viewMenu.addItem(NSMenuItem.separator())
        viewMenu.addItem(withTitle: "Increase Text Size", action: #selector(zoomInLearningPane(_:)), keyEquivalent: "+")
        viewMenu.addItem(withTitle: "Decrease Text Size", action: #selector(zoomOutLearningPane(_:)), keyEquivalent: "-")
        viewMenu.addItem(NSMenuItem.separator())
        viewMenu.addItem(withTitle: "Actual Size", action: #selector(resetLearningPaneZoom(_:)), keyEquivalent: "0")
        viewMenu.addItem(NSMenuItem.separator())
        viewMenu.addItem(withTitle: "Toggle Sidebar", action: #selector(toggleSidebar(_:)), keyEquivalent: "s").keyEquivalentModifierMask = [.command, .control]
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowItem.submenu = windowMenu
        mainMenu.addItem(windowItem)

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    @objc private func zoomInLearningPane(_ sender: Any?) {
        webView?.evaluateJavaScript("window.coursepathAdjustLearningZoom?.(1)")
    }

    @objc private func zoomOutLearningPane(_ sender: Any?) {
        webView?.evaluateJavaScript("window.coursepathAdjustLearningZoom?.(-1)")
    }

    @objc private func resetLearningPaneZoom(_ sender: Any?) {
        webView?.evaluateJavaScript("window.coursepathResetLearningZoom?.()")
    }

    @objc private func toggleSidebar(_ sender: Any?) {
        webView?.evaluateJavaScript("window.coursepathToggleSidebar?.()")
    }

    @objc private func searchLibrary(_ sender: Any?) { webView?.evaluateJavaScript("window.openLibrarySearch?.()") }
    @objc private func findInPage(_ sender: Any?) { webView?.evaluateJavaScript("window.focusSearch?.()") }
    @objc private func previousView(_ sender: Any?) { webView?.evaluateJavaScript("window.stepHistory?.(-1)") }
    @objc private func nextView(_ sender: Any?) { webView?.evaluateJavaScript("window.stepHistory?.(1)") }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, url.scheme == serviceURL.scheme,
           url.host == serviceURL.host, url.port == serviceURL.port,
           url.path.range(of: #"^/api/(courses|papers)/[^/]+/pdf$"#, options: .regularExpression) != nil {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let process = serverProcess, process.isRunning {
            process.terminate()
        }
        try? serverLogHandle?.close()
    }

    private func configureWindow() {
        let frame = NSRect(x: 0, y: 0, width: 1080, height: 760)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Coursepath"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = false
        let hour = Calendar.current.component(.hour, from: Date())
        window.appearance = NSAppearance(named: hour >= 18 || hour < 6 ? .darkAqua : .aqua)
        window.isMovableByWindowBackground = true
        window.minSize = NSSize(width: 760, height: 520)
        window.center()

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.userContentController.add(self, name: "theme")
        configuration.userContentController.add(self, name: "storageLocation")
        configuration.userContentController.add(self, name: "openExternal")
        configuration.userContentController.add(self, name: "revealFile")
        configuration.userContentController.add(self, name: "revealBridgeExtension")
        webView = WKWebView(frame: frame, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground")

        spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.controlSize = .regular
        spinner.startAnimation(nil)
        spinner.translatesAutoresizingMaskIntoConstraints = false

        let container = NSView(frame: frame)
        container.autoresizingMask = [.width, .height]
        container.addSubview(webView)
        container.addSubview(spinner)
        NSLayoutConstraint.activate([
            spinner.centerXAnchor.constraint(equalTo: container.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: container.centerYAnchor)
        ])
        window.contentView = container
        window.makeKeyAndOrderFront(nil)
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        if message.name == "theme", let theme = message.body as? String {
            window.appearance = NSAppearance(named: theme == "dark" ? .darkAqua : .aqua)
            return
        }
        if message.name == "storageLocation", let kind = message.body as? String {
            chooseStorageDirectory(kind: kind)
            return
        }
        if message.name == "openExternal", let rawURL = message.body as? String {
            openExternalURL(rawURL)
            return
        }
        if message.name == "revealFile", let rawPath = message.body as? String {
            revealFileInFinder(rawPath)
            return
        }
        if message.name == "revealBridgeExtension" {
            revealBridgeExtension()
        }
    }

    /// Stable location of the unpacked Coursepath Bridge extension. Chrome
    /// loads unpacked extensions from a path, so this lives outside the app
    /// bundle (which a rebuild replaces) and keeps the same path across updates.
    private func installedBridgeExtensionURL() -> URL? {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent("Coursepath", isDirectory: true)
            .appendingPathComponent("Coursepath Bridge", isDirectory: true)
    }

    /// Copy the bundled, test-free extension to its stable folder when it is
    /// missing or came from a different build. Takes no input from the page.
    @discardableResult
    private func installBridgeExtension() throws -> URL {
        let fileManager = FileManager.default
        guard let bundled = Bundle.main.resourceURL?.appendingPathComponent("extension", isDirectory: true),
              fileManager.fileExists(atPath: bundled.appendingPathComponent("manifest.json").path),
              let destination = installedBridgeExtensionURL() else {
            throw NSError(domain: "Coursepath", code: 6, userInfo: [NSLocalizedDescriptionKey: "This copy of Coursepath does not include the browser extension. Rebuild it with macos/build_app.sh."])
        }
        let stampName = ".coursepath-build"
        let bundledStamp = try? String(contentsOf: bundled.appendingPathComponent(stampName), encoding: .utf8)
        let installedStamp = try? String(contentsOf: destination.appendingPathComponent(stampName), encoding: .utf8)
        if bundledStamp != nil, bundledStamp == installedStamp,
           fileManager.fileExists(atPath: destination.appendingPathComponent("manifest.json").path) {
            return destination
        }
        try fileManager.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
        let staging = destination.deletingLastPathComponent()
            .appendingPathComponent(".Coursepath Bridge.staging-\(UUID().uuidString)", isDirectory: true)
        try fileManager.copyItem(at: bundled, to: staging)
        if fileManager.fileExists(atPath: destination.path) {
            _ = try fileManager.replaceItemAt(destination, withItemAt: staging)
        } else {
            try fileManager.moveItem(at: staging, to: destination)
        }
        return destination
    }

    private func revealBridgeExtension() {
        do {
            let folder = try installBridgeExtension()
            NSWorkspace.shared.activateFileViewerSelecting([folder])
        } catch {
            let alert = NSAlert()
            alert.messageText = "Coursepath could not show the extension folder"
            alert.informativeText = error.localizedDescription
            alert.addButton(withTitle: "OK")
            alert.beginSheetModal(for: window)
        }
    }

    private func revealFileInFinder(_ rawPath: String) {
        let url = URL(fileURLWithPath: rawPath).standardizedFileURL
        guard url.pathExtension.lowercased() == "pdf",
              FileManager.default.fileExists(atPath: url.path) else { return }
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }

    private func openExternalURL(_ rawURL: String) {
        guard let url = URL(string: rawURL), let scheme = url.scheme?.lowercased() else { return }
        let host = url.host?.lowercased()
        if scheme == "https", host == "chatgpt.com" || host == "claude.ai" {
            NSWorkspace.shared.open(url)
            return
        }
    }

    private func configureDockIcon() {
        guard let iconURL = Bundle.main.url(forResource: "Coursepath", withExtension: "icns"),
              let icon = NSImage(contentsOf: iconURL) else { return }
        NSApp.applicationIconImage = icon
    }

    private func connectToCoursepath() {
        healthCheck { [weak self] available, staleLocalHelper in
            guard let self else { return }
            if available {
                self.loadDashboard()
            } else {
                let launch = {
                    do {
                        try self.startServer()
                        self.waitForServer(attemptsRemaining: 60)
                    } catch {
                        self.showStartupError(error.localizedDescription)
                    }
                }
                if staleLocalHelper {
                    self.stopStaleLocalHelper()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: launch)
                } else {
                    launch()
                }
            }
        }
    }

    private func stopStaleLocalHelper() {
        let lookup = Process()
        let output = Pipe()
        lookup.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
        lookup.arguments = ["-nP", "-iTCP:8765", "-sTCP:LISTEN", "-t"]
        lookup.standardOutput = output
        guard (try? lookup.run()) != nil else { return }
        lookup.waitUntilExit()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        let processIDs = String(data: data, encoding: .utf8)?
            .split(whereSeparator: \.isNewline)
            .compactMap { Int32($0) } ?? []
        for processID in processIDs {
            let terminate = Process()
            terminate.executableURL = URL(fileURLWithPath: "/bin/kill")
            terminate.arguments = ["-TERM", String(processID)]
            try? terminate.run()
            terminate.waitUntilExit()
        }
    }

    private func startServer() throws {
        guard let pythonText = Bundle.main.object(forInfoDictionaryKey: "CoursepathPythonPath") as? String,
              !pythonText.isEmpty else {
            throw NSError(domain: "Coursepath", code: 2, userInfo: [NSLocalizedDescriptionKey: "Python could not be found."])
        }
        let root = try prepareRuntime()
        let python = URL(fileURLWithPath: pythonText)
        let tracker = root.appendingPathComponent("tracker.py")
        guard FileManager.default.fileExists(atPath: tracker.path) else {
            throw NSError(domain: "Coursepath", code: 3, userInfo: [NSLocalizedDescriptionKey: "Coursepath’s local service is missing."])
        }

        let process = Process()
        let logDirectory = configuredStateDirectory(root: root)
        try FileManager.default.createDirectory(at: logDirectory, withIntermediateDirectories: true)
        let logURL = logDirectory.appendingPathComponent("coursepath-server.log")
        if !FileManager.default.fileExists(atPath: logURL.path) {
            FileManager.default.createFile(atPath: logURL.path, contents: nil)
        }
        let logHandle = try FileHandle(forWritingTo: logURL)
        try logHandle.seekToEnd()
        process.executableURL = python
        process.arguments = [tracker.path, "serve", "--host", "127.0.0.1", "--port", "8765"]
        process.currentDirectoryURL = root
        var environment = ProcessInfo.processInfo.environment
        let toolDirectories = [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin").path,
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin"
        ]
        environment["PATH"] = toolDirectories.joined(separator: ":")
        environment["PYTHONUNBUFFERED"] = "1"
        environment["COURSEPATH_PROJECT_ROOT"] = root.path
        environment["COURSEPATH_STATE_DIR"] = configuredStateDirectory(root: root).path
        environment["COURSEPATH_MATERIALS_DIR"] = configuredMaterialsDirectory(root: root).path
        environment["COURSEPATH_HANDOFF_DIR"] = configuredHandoffDirectory(root: root).path
        process.environment = environment
        process.standardOutput = logHandle
        process.standardError = logHandle
        try process.run()
        serverProcess = process
        serverLogHandle = logHandle
        serverLogURL = logURL
    }

    private func prepareRuntime() throws -> URL {
        let fileManager = FileManager.default
        guard let applicationSupport = fileManager.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first,
        let bundledRuntime = Bundle.main.resourceURL?.appendingPathComponent("runtime", isDirectory: true) else {
            throw NSError(domain: "Coursepath", code: 4, userInfo: [NSLocalizedDescriptionKey: "Coursepath could not locate its bundled files."])
        }

        let root = applicationSupport.appendingPathComponent("Coursepath", isDirectory: true)
        try fileManager.createDirectory(at: root, withIntermediateDirectories: true)

        // Refresh app code on every launch while leaving user data untouched.
        for name in ["tracker.py", "static", "templates"] {
            let source = bundledRuntime.appendingPathComponent(name)
            let destination = root.appendingPathComponent(name)
            if fileManager.fileExists(atPath: destination.path) {
                try fileManager.removeItem(at: destination)
            }
            try fileManager.copyItem(at: source, to: destination)
        }

        if UserDefaults.standard.string(forKey: stateDirectoryKey) == nil {
            try fileManager.createDirectory(
                at: root.appendingPathComponent("handoffs", isDirectory: true),
                withIntermediateDirectories: true
            )
        }
        return root
    }

    private func configuredStateDirectory(root: URL) -> URL {
        if let path = UserDefaults.standard.string(forKey: stateDirectoryKey), !path.isEmpty {
            return URL(fileURLWithPath: path, isDirectory: true)
        }
        return root.appendingPathComponent("data", isDirectory: true)
    }

    private func configuredMaterialsDirectory(root: URL) -> URL {
        if let path = UserDefaults.standard.string(forKey: materialsDirectoryKey), !path.isEmpty {
            return URL(fileURLWithPath: path, isDirectory: true)
        }
        return root.appendingPathComponent("data", isDirectory: true)
    }

    private func configuredHandoffDirectory(root: URL) -> URL {
        if UserDefaults.standard.string(forKey: stateDirectoryKey) != nil {
            return configuredStateDirectory(root: root).appendingPathComponent("handoffs", isDirectory: true)
        }
        return root.appendingPathComponent("handoffs", isDirectory: true)
    }

    @objc private func openStorageLocations(_ sender: Any?) {
        webView.evaluateJavaScript("window.coursepathOpenStorageSettings?.()")
    }

    private func chooseStorageDirectory(kind: String) {
        guard kind == "state" || kind == "materials" else { return }
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "Use Folder"
        panel.message = kind == "state"
            ? "Choose where Coursepath should keep progress, chats, backups, and handoffs."
            : "Choose where Coursepath should keep imported PDFs and extracted page text."
        panel.beginSheetModal(for: window) { [weak self] response in
            guard response == .OK, let destination = panel.url else { return }
            self?.applyStorageDirectory(kind: kind, destination: destination)
        }
    }

    private func applyStorageDirectory(kind: String, destination: URL) {
        do {
            let root = try prepareRuntime()
            let current = kind == "state"
                ? configuredStateDirectory(root: root)
                : configuredMaterialsDirectory(root: root)
            let normalizedDestination = destination.standardizedFileURL
            if current.standardizedFileURL == normalizedDestination { return }

            let existing = destinationContainsCoursepathData(kind: kind, destination: normalizedDestination)
            let shouldCopy: Bool
            if existing {
                let alert = NSAlert()
                alert.messageText = "This folder already contains Coursepath data"
                alert.informativeText = "Coursepath can use the data already in this folder. Nothing will be overwritten."
                alert.addButton(withTitle: "Use Existing Data")
                alert.addButton(withTitle: "Cancel")
                guard alert.runModal() == .alertFirstButtonReturn else { return }
                shouldCopy = false
            } else {
                let alert = NSAlert()
                alert.messageText = kind == "state" ? "Move learning progress here?" : "Move course materials here?"
                alert.informativeText = "Coursepath can copy your current data into this folder. The original copy will remain in place as a backup."
                alert.addButton(withTitle: "Copy Current Data")
                alert.addButton(withTitle: "Cancel")
                let response = alert.runModal()
                guard response == .alertFirstButtonReturn else { return }
                shouldCopy = true
            }

            stopServer()
            try FileManager.default.createDirectory(at: normalizedDestination, withIntermediateDirectories: true)
            if shouldCopy {
                try copyStorageData(kind: kind, root: root, source: current, destination: normalizedDestination)
            }
            UserDefaults.standard.set(normalizedDestination.path, forKey: kind == "state" ? stateDirectoryKey : materialsDirectoryKey)
            spinner.isHidden = false
            spinner.startAnimation(nil)
            try startServer()
            waitForServer(attemptsRemaining: 80)
        } catch {
            showStorageError(error.localizedDescription)
        }
    }

    private func destinationContainsCoursepathData(kind: String, destination: URL) -> Bool {
        let names = kind == "state" ? ["state.json", "backups", "handoffs"] : ["courses", "papers"]
        return names.contains { name in
            let item = destination.appendingPathComponent(name)
            guard FileManager.default.fileExists(atPath: item.path) else { return false }
            if let contents = try? FileManager.default.contentsOfDirectory(atPath: item.path) {
                return !contents.isEmpty
            }
            return true
        }
    }

    private func copyStorageData(kind: String, root: URL, source: URL, destination: URL) throws {
        let fileManager = FileManager.default
        var pairs: [(URL, URL)] = []
        if kind == "state" {
            for name in ["state.json", "backups", "chatgpt-login.log", "claude-login.log", "coursepath-server.log"] {
                pairs.append((source.appendingPathComponent(name), destination.appendingPathComponent(name)))
            }
            pairs.append((configuredHandoffDirectory(root: root), destination.appendingPathComponent("handoffs", isDirectory: true)))
        } else {
            for name in ["courses", "papers"] {
                pairs.append((source.appendingPathComponent(name), destination.appendingPathComponent(name)))
            }
        }
        for (from, to) in pairs where fileManager.fileExists(atPath: from.path) {
            if fileManager.fileExists(atPath: to.path) {
                var isFromDirectory: ObjCBool = false
                var isToDirectory: ObjCBool = false
                fileManager.fileExists(atPath: from.path, isDirectory: &isFromDirectory)
                fileManager.fileExists(atPath: to.path, isDirectory: &isToDirectory)
                let destinationIsEmptyDirectory: Bool
                if isFromDirectory.boolValue && isToDirectory.boolValue {
                    destinationIsEmptyDirectory = try fileManager.contentsOfDirectory(atPath: to.path).isEmpty
                } else {
                    destinationIsEmptyDirectory = false
                }
                if destinationIsEmptyDirectory {
                    for child in try fileManager.contentsOfDirectory(at: from, includingPropertiesForKeys: nil) {
                        try fileManager.copyItem(at: child, to: to.appendingPathComponent(child.lastPathComponent))
                    }
                    continue
                }
                throw NSError(domain: "Coursepath", code: 8, userInfo: [NSLocalizedDescriptionKey: "The selected folder changed while data was being copied. No existing files were overwritten."])
            }
            try fileManager.copyItem(at: from, to: to)
        }
    }

    private func stopServer() {
        if let process = serverProcess, process.isRunning {
            process.terminate()
            process.waitUntilExit()
        }
        serverProcess = nil
        try? serverLogHandle?.close()
        serverLogHandle = nil
    }

    private func showStorageError(_ message: String) {
        let alert = NSAlert()
        alert.messageText = "Coursepath couldn’t change that location"
        alert.informativeText = message
        alert.alertStyle = .warning
        alert.addButton(withTitle: "OK")
        alert.runModal()
        if serverProcess == nil {
            try? startServer()
            waitForServer(attemptsRemaining: 80)
        }
    }

    private func healthCheck(completion: @escaping (Bool, Bool) -> Void) {
        var request = URLRequest(url: serviceURL.appendingPathComponent("api/health"))
        request.timeoutInterval = 0.5
        URLSession.shared.dataTask(with: request) { data, response, _ in
            let responded = (response as? HTTPURLResponse)?.statusCode == 200
            let payload = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let expectedVersion = Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "")
            let runtimeVersion = payload?["runtime_version"] as? Int
            let root = payload?["root"] as? String
            let expectedRoot = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
                .first?.appendingPathComponent("Coursepath", isDirectory: true).path
            let available = responded && runtimeVersion == expectedVersion
            let staleLocalHelper = responded && !available && root == expectedRoot
            DispatchQueue.main.async { completion(available, staleLocalHelper) }
        }.resume()
    }

    private func waitForServer(attemptsRemaining: Int) {
        healthCheck { [weak self] available, _ in
            guard let self else { return }
            if available {
                self.loadDashboard()
            } else if let process = self.serverProcess, !process.isRunning {
                self.showStartupError(self.serverFailureMessage())
            } else if attemptsRemaining > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
                    self.waitForServer(attemptsRemaining: attemptsRemaining - 1)
                }
            } else {
                self.showStartupError("Coursepath could not start its local service.")
            }
        }
    }

    private func serverFailureMessage() -> String {
        guard let logURL = serverLogURL,
              let data = try? Data(contentsOf: logURL),
              let text = String(data: data.suffix(6000), encoding: .utf8),
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return "Coursepath’s local service exited before it became ready."
        }
        return "Coursepath’s local service exited before it became ready.\n\n\(text)"
    }

    private func loadDashboard() {
        webView.load(URLRequest(url: serviceURL))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        spinner.stopAnimation(nil)
        spinner.isHidden = true
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.allowedContentTypes = [.pdf]
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    private func showStartupError(_ message: String) {
        spinner.stopAnimation(nil)
        spinner.isHidden = true
        let alert = NSAlert()
        alert.messageText = "Coursepath couldn’t open"
        alert.informativeText = message
        alert.alertStyle = .warning
        alert.addButton(withTitle: "Quit")
        alert.runModal()
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
