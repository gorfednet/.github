import XCTest

/// The hands of `ios-safari-edges.mjs`: real touches in the simulator's own Safari. It asks the script for the
/// next gesture, makes it, and says so. Everything that is judged is judged in the script.
final class Drive: XCTestCase {
  let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
  let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
  let base = ProcessInfo.processInfo.environment["BARS_URL"]!

  func fetch(_ path: String) -> String? {
    let done = DispatchSemaphore(value: 0)
    var body: String?
    var request = URLRequest(url: URL(string: base + path)!)
    request.timeoutInterval = 60
    URLSession.shared.dataTask(with: request) { data, _, _ in
      body = data.flatMap { String(data: $0, encoding: .utf8) }
      done.signal()
    }.resume()
    done.wait()
    return body
  }

  /// A finger across the middle of the screen, whichever app is in front.
  func drag(from start: CGFloat, to end: CGFloat) {
    let screen = springboard.coordinate(withNormalizedOffset: .zero)
    let size = springboard.frame.size
    let a = screen.withOffset(CGVector(dx: size.width * 0.5, dy: size.height * start))
    let b = screen.withOffset(CGVector(dx: size.width * 0.5, dy: size.height * end))
    a.press(forDuration: 0.02, thenDragTo: b, withVelocity: .fast, thenHoldForDuration: 0)
  }

  func tap(_ app: XCUIApplication, _ label: String) -> Bool {
    let element = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
    guard element.waitForExistence(timeout: 5) else { return false }
    element.tap()
    return true
  }

  /// Home screen icons sit on several pages. Told by its place on the screen: `isHittable` ends
  /// the test for an icon on a page out of view, where it should say no.
  func open(_ name: String) -> Bool {
    let icon = springboard.icons[name].firstMatch
    guard icon.waitForExistence(timeout: 5) else { return false }
    for _ in 0..<6 {
      let place = icon.frame
      if !place.isEmpty, springboard.frame.contains(place) {
        icon.tap() // Not by coordinate: that opened the app on a white page, every time.
        return true
      }
      springboard.swipeLeft()
    }
    return false
  }

  func testDrive() throws {
    while let gesture = fetch("/__bars/next") {
      var result = "ok"
      let parts = gesture.split(separator: ":", maxSplits: 1).map(String.init)
      switch parts[0] {
      case "stop": return
      case "wait": continue
      case "up": drag(from: 0.75, to: 0.3)
      case "down": drag(from: 0.4, to: 0.55)
      case "sideways": XCUIDevice.shared.orientation = .landscapeLeft
      case "upright": XCUIDevice.shared.orientation = .portrait
      case "home": XCUIDevice.shared.press(.home)
      case "tap": result = tap(safari, parts[1]) ? "ok" : "missing"
      case "icon": result = open(parts[1]) ? "ok" : "missing"
      case "tapat": // x,y in points of the screen
        let at = parts[1].split(separator: ",").compactMap { Double($0) }
        springboard.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: at[0], dy: at[1])).tap()
      case "tree": result = (parts.count > 1 ? springboard : safari).debugDescription
      default: result = "unknown"
      }
      var request = URLRequest(url: URL(string: base + "/__bars/done")!)
      request.httpMethod = "POST"
      request.httpBody = result.data(using: .utf8)
      let done = DispatchSemaphore(value: 0)
      URLSession.shared.dataTask(with: request) { _, _, _ in done.signal() }.resume()
      done.wait()
    }
  }
}
