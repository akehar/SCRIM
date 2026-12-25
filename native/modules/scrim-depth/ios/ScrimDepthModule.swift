import ARKit
import CoreImage
import CoreVideo
import ExpoModulesCore
import ImageIO
import UIKit

public final class ScrimDepthModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ScrimDepth")

    Events("onMogeProgress")

    Function("isSupported") { () -> Bool in
      return ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth)
    }

    Function("mogeSupported") { () -> Bool in
      MoGe2Engine.shared.isSupported
    }

    Function("mogeStatus") { () -> [String: Any] in
      MoGe2Engine.shared.status()
    }

    AsyncFunction("prepareMoge") { (promise: Promise) in
      MoGe2Engine.shared.onProgress = { [weak self] payload in
        self?.sendEvent("onMogeProgress", payload)
      }
      Task {
        do {
          let status = try await MoGe2Engine.shared.prepare()
          promise.resolve(status)
        } catch {
          promise.reject("E_MOGE", error.localizedDescription)
        }
      }
    }

    AsyncFunction("estimateMoge") { (photoDataURL: String, promise: Promise) in
      MoGe2Engine.shared.onProgress = { [weak self] payload in
        self?.sendEvent("onMogeProgress", payload)
      }
      Task {
        do {
          let maps = try await MoGe2Engine.shared.estimate(photoDataURL: photoDataURL)
          promise.resolve(maps)
        } catch {
          promise.reject("E_MOGE", error.localizedDescription)
        }
      }
    }

    AsyncFunction("lockFrameRelight") { (promise: Promise) in
      MoGe2Engine.shared.onProgress = { [weak self] payload in
        self?.sendEvent("onMogeProgress", payload)
      }
      DispatchQueue.main.async {
        let finish: (String?) -> Void = { photo in
          guard let photo else {
            promise.reject("E_NO_FRAME", "Could not lock a camera frame.")
            return
          }
          Task {
            do {
              var maps = try await MoGe2Engine.shared.estimate(photoDataURL: photo)
              maps["photoDataUrl"] = photo
              promise.resolve(maps)
            } catch {
              var fallback: [String: Any] = [
                "ok": true,
                "photoDataUrl": photo,
                "source": "lidar",
                "fallback": true,
                "error": error.localizedDescription,
              ]
              if let depth = LiveDepth.latest?["depth"] { fallback["depthDataUrl"] = depth }
              promise.resolve(fallback)
            }
          }
        }
        if LiveDepth.isRunning {
          LiveDepth.captureLockedPhoto(done: finish)
          DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
            if LiveDepth.pendingLock {
              LiveDepth.cancelLock()
              finish(LiveDepth.latestPhoto)
            }
          }
        } else {
          StillFrame.capture(done: finish)
        }
      }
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
  static var latestPhoto: String?
  private static var active: LiveDepth?
  private let session = ARSession()
  private var last = Date.distantPast
  private var encoding = false
  private var lockNext: ((String?) -> Void)?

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
    latestPhoto = nil
  }

  static var isRunning: Bool { active != nil }
  static var pendingLock: Bool { active?.lockNext != nil }

  static func captureLockedPhoto(done: @escaping (String?) -> Void) {
    guard let live = active else {
      done(latestPhoto)
      return
    }
    live.lockNext = done
  }

  static func cancelLock() {
    active?.lockNext = nil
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
    let locking = lockNext
    lockNext = nil
    DispatchQueue.global(qos: .userInitiated).async {
      defer { DispatchQueue.main.async { self.encoding = false } }
      do {
        let photo = try DepthHelpers.jpegDataURL(from: img, maxSide: 720, quality: 0.62)
        let depthURL = try DepthHelpers.depthPNGDataURL(from: dmap)
        LiveDepth.latest = ["ok": true, "photo": photo, "depth": depthURL, "ts": now.timeIntervalSince1970]
        if let locking {
          let hi = try DepthHelpers.jpegDataURL(from: img, maxSide: 1280, quality: 0.86)
          LiveDepth.latestPhoto = hi
          DispatchQueue.main.async { locking(hi) }
        } else if LiveDepth.latestPhoto == nil {
          LiveDepth.latestPhoto = try? DepthHelpers.jpegDataURL(from: img, maxSide: 1280, quality: 0.86)
        }
      } catch {
        if let locking { DispatchQueue.main.async { locking(LiveDepth.latestPhoto) } }
      }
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

private final class StillFrame: NSObject, ARSessionDelegate {
  private static var active: StillFrame?
  private let session = ARSession()
  private let done: (String?) -> Void
  private var finished = false

  static func capture(done: @escaping (String?) -> Void) {
    guard active == nil else {
      done(nil)
      return
    }
    let shot = StillFrame(done: done)
    active = shot
    shot.session.delegate = shot
    shot.session.run(ARWorldTrackingConfiguration())
    DispatchQueue.main.asyncAfter(deadline: .now() + 4) { shot.finish(nil) }
  }

  private init(done: @escaping (String?) -> Void) {
    self.done = done
    super.init()
  }

  func session(_ session: ARSession, didUpdate frame: ARFrame) {
    guard !finished else { return }
    finished = true
    let img = frame.capturedImage
    session.pause()
    DispatchQueue.global(qos: .userInitiated).async {
      let photo = try? DepthHelpers.jpegDataURL(from: img, maxSide: 1280, quality: 0.86)
      DispatchQueue.main.async { self.finish(photo) }
    }
  }

  private func finish(_ photo: String?) {
    guard Self.active === self else { return }
    session.pause()
    Self.active = nil
    done(photo)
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
