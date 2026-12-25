import ARKit
import CoreImage
import ExpoModulesCore
import ImageIO
import UIKit

public final class ScrimDepthModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ScrimDepth")

    Function("isSupported") { () -> Bool in
      return ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth)
    }

    AsyncFunction("captureDepthShot") { (promise: Promise) in
      DispatchQueue.main.async { DepthShot.begin(promise: promise) }
    }

    AsyncFunction("startLive") { (promise: Promise) in
      DispatchQueue.main.async { LiveDepth.begin(promise: promise) }
    }

    Function("stopLive") {
      DispatchQueue.main.async { LiveDepth.stop() }
    }

    AsyncFunction("latestFrame") { (promise: Promise) in
      DispatchQueue.main.async {
        if let f = LiveDepth.latest {
          promise.resolve(f)
        } else {
          promise.resolve(["ok": false, "waiting": true])
        }
      }
    }
  }
}

private final class LiveDepth: NSObject, ARSessionDelegate {
  static var latest: [String: Any]?
  private static var active: LiveDepth?
  private let session = ARSession()
  private var last = Date.distantPast
  private var encoding = false

  static func begin(promise: Promise) {
    guard ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth) else {
      promise.reject("E_NO_LIDAR", "LiDAR required (iPhone Pro).")
      return
    }
    if active != nil { promise.resolve(["ok": true, "already": true]); return }
    let live = LiveDepth()
    active = live
    live.start()
    promise.resolve(["ok": true])
  }

  static func stop() {
    active?.session.pause()
    active = nil
    latest = nil
  }

  private func start() {
    let config = ARWorldTrackingConfiguration()
    if ARWorldTrackingConfiguration.supportsFrameSemantics(.smoothedSceneDepth) {
      config.frameSemantics = [.sceneDepth, .smoothedSceneDepth]
    } else {
      config.frameSemantics = [.sceneDepth]
    }
    session.delegate = self
    session.run(config)
  }

  func session(_ session: ARSession, didUpdate frame: ARFrame) {
    let now = Date()
    // ~12 fps: fast enough for a live preview, slow enough that JPEG/depth
    // encoding and the WebView bridge do not back up.
    guard now.timeIntervalSince(last) >= 0.08 else { return }
    guard !encoding else { return }
    last = now
    encoding = true
    guard let depth = frame.smoothedSceneDepth ?? frame.sceneDepth else {
      encoding = false
      return
    }
    let img = frame.capturedImage
    let dmap = depth.depthMap
    DispatchQueue.global(qos: .userInitiated).async {
      defer { DispatchQueue.main.async { self.encoding = false } }
      do {
        let photo = try DepthHelpers.jpegDataURL(from: img, maxSide: 720, quality: 0.62)
        let depthURL = try DepthHelpers.depthPNGDataURL(from: dmap)
        LiveDepth.latest = ["ok": true, "photo": photo, "depth": depthURL, "ts": now.timeIntervalSince1970]
      } catch {}
    }
  }
}

private enum DepthHelpers {
  static let ci = CIContext()

  static func jpegDataURL(from pixelBuffer: CVPixelBuffer, maxSide: CGFloat = 1280, quality: CGFloat = 0.82) throws -> String {
    var image = CIImage(cvPixelBuffer: pixelBuffer).oriented(.right)
    let longest = max(image.extent.width, image.extent.height)
    if longest > maxSide {
      let scale = maxSide / longest
      image = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    }
    guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let data = ci.jpegRepresentation(
            of: image,
            colorSpace: cs,
            options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: quality]
          )
    else { throw NSError(domain: "Scrim", code: 1) }
    return "data:image/jpeg;base64," + data.base64EncodedString()
  }

  static func depthPNGDataURL(from depthMap: CVPixelBuffer) throws -> String {
    CVPixelBufferLockBaseAddress(depthMap, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(depthMap, .readOnly) }
    let w = CVPixelBufferGetWidth(depthMap)
    let h = CVPixelBufferGetHeight(depthMap)
    let rb = CVPixelBufferGetBytesPerRow(depthMap)
    guard let base = CVPixelBufferGetBaseAddress(depthMap) else { throw NSError(domain: "Scrim", code: 2) }
    var disp = [Float](repeating: 0, count: w * h)
    var finite: [Float] = []
    for y in 0..<h {
      let row = base.advanced(by: y * rb).assumingMemoryBound(to: Float32.self)
      for x in 0..<w {
        let m = row[x]
        let d: Float = (m.isFinite && m > 0.01) ? 1.0 / m : 0
        disp[y * w + x] = d
        if d > 0 { finite.append(d) }
      }
    }
    guard !finite.isEmpty else { throw NSError(domain: "Scrim", code: 3) }
    finite.sort()
    let lo = finite[Int(Float(finite.count - 1) * 0.02)]
    let hi = finite[Int(Float(finite.count - 1) * 0.98)]
    let span = max(hi - lo, 1e-6)
    // 16-bit depth packed into RG. 8-bit grayscale turned a sloped wall into
    // discrete contours, and the relight shader lit those steps as zebra stripes.
    var rgba = [UInt8](repeating: 0, count: w * h * 4)
    for i in 0..<(w * h) {
      let n = UInt16(max(0, min(65535, Int(((disp[i] - lo) / span) * 65535.0))))
      rgba[i * 4] = UInt8(n >> 8)
      rgba[i * 4 + 1] = UInt8(n & 255)
      rgba[i * 4 + 2] = 0
      rgba[i * 4 + 3] = 255
    }
    guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = rgba.withUnsafeMutableBytes({
            CGContext(data: $0.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
          }),
          let cg = ctx.makeImage()
    else { throw NSError(domain: "Scrim", code: 5) }
    let rot = CIImage(cgImage: cg).oriented(.right)
    guard let out = ci.createCGImage(rot, from: rot.extent),
          let png = UIImage(cgImage: out).pngData()
    else { throw NSError(domain: "Scrim", code: 6) }
    return "data:image/png;base64," + png.base64EncodedString()
  }
}

private final class DepthShot: NSObject, ARSessionDelegate {
  private static var active: DepthShot?
  private let session = ARSession()
  private let promise: Promise
  private var frameCount = 0
  private var done = false

  static func begin(promise: Promise) {
    guard ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth) else {
      promise.reject("E_NO_LIDAR", "This device has no LiDAR scene depth (Pro models only).")
      return
    }
    guard active == nil else {
      promise.reject("E_BUSY", "A depth capture is already running.")
      return
    }
    let shot = DepthShot(promise: promise)
    active = shot
    shot.start()
  }

  private init(promise: Promise) { self.promise = promise; super.init() }

  private func start() {
    let config = ARWorldTrackingConfiguration()
    config.frameSemantics = ARWorldTrackingConfiguration.supportsFrameSemantics(.smoothedSceneDepth)
      ? [.sceneDepth, .smoothedSceneDepth]
      : [.sceneDepth]
    session.delegate = self
    session.run(config)
    DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
      self?.finish(error: ("E_TIMEOUT", "LiDAR capture timed out — try again in better light."))
    }
  }

  func session(_ session: ARSession, didUpdate frame: ARFrame) {
    guard !done else { return }
    frameCount += 1
    guard frameCount >= 18 else { return }
    guard let depth = frame.smoothedSceneDepth ?? frame.sceneDepth else { return }
    done = true
    let capturedImage = frame.capturedImage
    let depthMap = depth.depthMap
    session.pause()
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      guard let self else { return }
      do {
        let photo = try DepthHelpers.jpegDataURL(from: capturedImage)
        let depthURL = try DepthHelpers.depthPNGDataURL(from: depthMap)
        self.resolve(["photo": photo, "depth": depthURL, "ok": true])
      } catch {
        self.rejectNow("E_CONVERT", error.localizedDescription)
      }
    }
  }

  func session(_ session: ARSession, didFailWithError error: Error) {
    finish(error: ("E_ARKIT", error.localizedDescription))
  }

  private var settled = false
  private func resolve(_ value: [String: Any]) {
    DispatchQueue.main.async {
      guard !self.settled else { return }
      self.settled = true
      self.promise.resolve(value)
      Self.active = nil
    }
  }
  private func rejectNow(_ code: String, _ message: String) {
    DispatchQueue.main.async {
      guard !self.settled else { return }
      self.settled = true
      self.promise.reject(code, message)
      Self.active = nil
    }
  }
  private func finish(error: (String, String)) {
    guard !settled else { return }
    done = true
    session.pause()
    rejectNow(error.0, error.1)
  }
}
