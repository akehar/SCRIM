import CoreML
import CoreVideo
import Foundation
import ObjectiveC
import UIKit

/// On-device MoGe-2 ViT-B Normal (504×504).
/// Model card: mlboydaisuke/MoGe-2-ViT-B-CoreML
/// Input: `image` 504×504 RGB (ImageType, scaled to [0, 1] by Core ML).
/// Outputs: `points` (1,504,504,3), `depth` (1,504,504), `normal` (1,504,504,3),
/// `mask` (1,504,504), `metric_scale` (1,).
/// Normals are unit vectors in [-1, 1], OpenCV camera space: +x right, +y down, +z forward.
final class MoGe2Engine {
  static let shared = MoGe2Engine()
  static let modelName = "MoGe2_ViTB_Normal_504"
  static let inputSize = 504
  static let downloadURLs = [
    "https://huggingface.co/mlboydaisuke/MoGe-2-ViT-B-CoreML/resolve/main/MoGe2_ViTB_Normal_504.mlpackage.zip",
    "https://huggingface.co/mlboydaisuke/coreml-zoo/resolve/main/moge2/MoGe2_ViTB_Normal_504.mlpackage.zip",
  ]

  private let lock = NSLock()
  private var model: MLModel?
  private var preparing = false
  var onProgress: (([String: Any]) -> Void)?
  private static var progressObservationKey: UInt8 = 0

  /// NSLock.lock() is unavailable from async contexts in Swift 6, so locking stays in sync helpers.
  private func withLock<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }

  var isSupported: Bool {
    if #available(iOS 17.0, *) { return true }
    return false
  }

  func status() -> [String: Any] {
    let cached = compiledModelURL() != nil
    return [
      "ok": true,
      "supported": isSupported,
      "ready": model != nil || cached,
      "cached": cached,
      "bundled": bundledModelURL() != nil,
      "bytes": 184 * 1024 * 1024,
      "source": "moge2",
    ]
  }

  func prepare() async throws -> [String: Any] {
    guard isSupported else {
      throw NSError(domain: "ScrimMoGe", code: 1, userInfo: [NSLocalizedDescriptionKey: "HD normals need iOS 17 or later."])
    }
    try await ensureModel()
    return status()
  }

  func estimate(photoDataURL: String) async throws -> [String: Any] {
    guard isSupported else {
      throw NSError(domain: "ScrimMoGe", code: 1, userInfo: [NSLocalizedDescriptionKey: "HD normals need iOS 17 or later."])
    }
    try await ensureModel()
    guard let image = Self.image(from: photoDataURL) else {
      throw NSError(domain: "ScrimMoGe", code: 2, userInfo: [NSLocalizedDescriptionKey: "Could not read the locked photo."])
    }
    let started = Date()
    let maps = try predict(image: image)
    let photo = try Self.jpegDataURL(image, maxSide: 1280, quality: 0.86)
    let normal = try Self.normalPNGDataURL(maps.normal, size: Self.inputSize)
    let depth = try Self.depthPNGDataURL(maps.depth, mask: maps.mask, size: Self.inputSize)
    let ms = Int(Date().timeIntervalSince(started) * 1000)
    return [
      "ok": true,
      "photoDataUrl": photo,
      "normalDataUrl": normal,
      "depthDataUrl": depth,
      "depthEncoding": "rg16",
      "source": "moge2",
      "inferenceMs": ms,
      "width": Self.inputSize,
      "height": Self.inputSize,
    ]
  }

  private func ensureModel() async throws {
    if model != nil { return }
    let shouldWait = withLock { () -> Bool in
      if preparing { return true }
      preparing = true
      return false
    }
    if shouldWait {
      while model == nil && withLock({ preparing }) {
        try await Task.sleep(nanoseconds: 120_000_000)
      }
      if model != nil { return }
      withLock { preparing = true }
    }
    defer { withLock { preparing = false } }
    if let url = compiledModelURL() ?? bundledCompiledURL() {
      emit(["phase": "load", "progress": 1, "message": "Loading HD normals…"])
      model = try load(url)
      emit(["phase": "ready", "progress": 1, "message": "MoGe-2 HD Normals"])
      return
    }
    if let package = bundledPackageURL() {
      emit(["phase": "compile", "progress": 0.2, "message": "Compiling bundled HD normals…"])
      let compiled = try await MLModel.compileModel(at: package)
      let dest = cacheDir().appendingPathComponent("\(Self.modelName).mlmodelc")
      try? FileManager.default.removeItem(at: dest)
      try FileManager.default.copyItem(at: compiled, to: dest)
      model = try load(dest)
      emit(["phase": "ready", "progress": 1, "message": "MoGe-2 HD Normals"])
      return
    }
    let zipURL = cacheDir().appendingPathComponent("\(Self.modelName).mlpackage.zip")
    try await download(to: zipURL)
    emit(["phase": "unzip", "progress": 0.92, "message": "Unpacking HD normals…"])
    let unpack = cacheDir().appendingPathComponent("unpack", isDirectory: true)
    try? FileManager.default.removeItem(at: unpack)
    try ZipExtract.unzip(archive: zipURL, to: unpack)
    guard let package = findPackage(in: unpack) else {
      throw NSError(domain: "ScrimMoGe", code: 3, userInfo: [NSLocalizedDescriptionKey: "The downloaded archive did not contain MoGe2_ViTB_Normal_504.mlpackage."])
    }
    emit(["phase": "compile", "progress": 0.96, "message": "Compiling HD normals for this iPhone…"])
    let compiled = try await MLModel.compileModel(at: package)
    let dest = cacheDir().appendingPathComponent("\(Self.modelName).mlmodelc")
    try? FileManager.default.removeItem(at: dest)
    try FileManager.default.copyItem(at: compiled, to: dest)
    try? FileManager.default.removeItem(at: zipURL)
    try? FileManager.default.removeItem(at: unpack)
    model = try load(dest)
    emit(["phase": "ready", "progress": 1, "message": "MoGe-2 HD Normals"])
  }

  private func load(_ url: URL) throws -> MLModel {
    let config = MLModelConfiguration()
    config.computeUnits = .all
    return try MLModel(contentsOf: url, configuration: config)
  }

  private func download(to dest: URL) async throws {
    try FileManager.default.createDirectory(at: cacheDir(), withIntermediateDirectories: true)
    var lastError: Error?
    for urlString in Self.downloadURLs {
      guard let url = URL(string: urlString) else { continue }
      emit(["phase": "download", "progress": 0, "message": "Download HD Normals (184 MB)"])
      do {
        try await downloadOnce(url: url, to: dest)
        return
      } catch {
        lastError = error
      }
    }
    throw lastError ?? NSError(domain: "ScrimMoGe", code: 4, userInfo: [NSLocalizedDescriptionKey: "Could not download HD normals."])
  }

  private func downloadOnce(url: URL, to dest: URL) async throws {
    try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
      let task = URLSession.shared.downloadTask(with: url) { temp, response, error in
        if let error { cont.resume(throwing: error); return }
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard let temp, (200..<300).contains(code) else {
          cont.resume(throwing: NSError(domain: "ScrimMoGe", code: 5, userInfo: [NSLocalizedDescriptionKey: "HD normals download failed (\(code))."]))
          return
        }
        do {
          try? FileManager.default.removeItem(at: dest)
          try FileManager.default.moveItem(at: temp, to: dest)
          cont.resume()
        } catch {
          cont.resume(throwing: error)
        }
      }
      let obs = task.progress.observe(\.fractionCompleted, options: [.new]) { [weak self] progress, _ in
        let pct = progress.fractionCompleted
        self?.emit([
          "phase": "download",
          "progress": pct,
          "message": "Download HD Normals (184 MB) · \(Int(pct * 100))%",
        ])
      }
      objc_setAssociatedObject(task, &Self.progressObservationKey, obs, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
      task.resume()
    }
  }

  private struct Maps {
    let depth: [Float]
    let normal: [Float]
    let mask: [Float]
  }

  private func predict(image: UIImage) throws -> Maps {
    guard let model else {
      throw NSError(domain: "ScrimMoGe", code: 6, userInfo: [NSLocalizedDescriptionKey: "HD normals are not loaded."])
    }
    let square = try Self.stretch(image, size: Self.inputSize)
    let buffer = try Self.bgraBuffer(square)
    let input = try MLDictionaryFeatureProvider(dictionary: ["image": MLFeatureValue(pixelBuffer: buffer)])
    let output = try model.prediction(from: input)
    guard
      let depthArr = output.featureValue(for: "depth")?.multiArrayValue,
      let normalArr = output.featureValue(for: "normal")?.multiArrayValue,
      let maskArr = output.featureValue(for: "mask")?.multiArrayValue
    else {
      throw NSError(domain: "ScrimMoGe", code: 7, userInfo: [NSLocalizedDescriptionKey: "MoGe-2 returned an unexpected output shape."])
    }
    let scaleArr = output.featureValue(for: "metric_scale")?.multiArrayValue
    let scale: Float = (scaleArr?.count ?? 0) > 0 ? scaleArr![0].floatValue : 1
    var depth = Self.read2D(depthArr, size: Self.inputSize)
    let normal = Self.read3D(normalArr, size: Self.inputSize)
    let mask = Self.read2D(maskArr, size: Self.inputSize)
    for i in depth.indices { depth[i] *= scale }
    return Maps(depth: depth, normal: normal, mask: mask)
  }

  private func cacheDir() -> URL {
    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory
    return base.appendingPathComponent("ScrimModels", isDirectory: true)
  }

  private func compiledModelURL() -> URL? {
    let url = cacheDir().appendingPathComponent("\(Self.modelName).mlmodelc")
    return FileManager.default.fileExists(atPath: url.path) ? url : nil
  }

  private func bundledCompiledURL() -> URL? {
    Bundle.main.url(forResource: Self.modelName, withExtension: "mlmodelc")
  }

  private func bundledPackageURL() -> URL? {
    Bundle.main.url(forResource: Self.modelName, withExtension: "mlpackage")
  }

  private func bundledModelURL() -> URL? {
    bundledCompiledURL() ?? bundledPackageURL()
  }

  private func findPackage(in root: URL) -> URL? {
    let direct = root.appendingPathComponent("\(Self.modelName).mlpackage")
    if FileManager.default.fileExists(atPath: direct.path) { return direct }
    let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil)
    while let url = enumerator?.nextObject() as? URL {
      if url.pathExtension == "mlpackage" { return url }
    }
    return nil
  }

  private func emit(_ payload: [String: Any]) {
    onProgress?(payload)
  }

  // MARK: - Tensor reads (ANE strides are often non-contiguous)

  private static func read2D(_ array: MLMultiArray, size: Int) -> [Float] {
    let strides = array.strides.map { $0.intValue }
    let rank = strides.count
    let rowStride = rank >= 2 ? strides[rank - 2] : size
    let colStride = rank >= 1 ? strides[rank - 1] : 1
    var out = [Float](repeating: 0, count: size * size)
    for y in 0..<size {
      for x in 0..<size {
        out[y * size + x] = floatAt(array, offset: y * rowStride + x * colStride)
      }
    }
    return out
  }

  private static func read3D(_ array: MLMultiArray, size: Int) -> [Float] {
    let strides = array.strides.map { $0.intValue }
    let rank = strides.count
    let rowStride = rank >= 3 ? strides[rank - 3] : size * 3
    let colStride = rank >= 2 ? strides[rank - 2] : 3
    let chStride = rank >= 1 ? strides[rank - 1] : 1
    var out = [Float](repeating: 0, count: size * size * 3)
    for y in 0..<size {
      for x in 0..<size {
        let dst = (y * size + x) * 3
        let src = y * rowStride + x * colStride
        out[dst] = floatAt(array, offset: src)
        out[dst + 1] = floatAt(array, offset: src + chStride)
        out[dst + 2] = floatAt(array, offset: src + 2 * chStride)
      }
    }
    return out
  }

  private static func floatAt(_ array: MLMultiArray, offset: Int) -> Float {
    switch array.dataType {
    case .float32:
      return array.dataPointer.assumingMemoryBound(to: Float.self)[offset]
    case .float16:
      let bits = array.dataPointer.assumingMemoryBound(to: UInt16.self)[offset]
      return Float(Float16(bitPattern: bits))
    case .double:
      return Float(array.dataPointer.assumingMemoryBound(to: Double.self)[offset])
    default:
      return array[offset].floatValue
    }
  }

  // MARK: - Image helpers

  private static func image(from dataURL: String) -> UIImage? {
    guard let comma = dataURL.firstIndex(of: ",") else { return UIImage(contentsOfFile: dataURL) }
    let b64 = String(dataURL[dataURL.index(after: comma)...])
    guard let data = Data(base64Encoded: b64) else { return nil }
    return UIImage(data: data)
  }

  private static func jpegDataURL(_ image: UIImage, maxSide: CGFloat, quality: CGFloat) throws -> String {
    let longest = max(image.size.width, image.size.height)
    let scale = longest > maxSide ? maxSide / longest : 1
    let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
    let renderer = UIGraphicsImageRenderer(size: size)
    let scaled = renderer.image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
    guard let data = scaled.jpegData(compressionQuality: quality) else {
      throw NSError(domain: "ScrimMoGe", code: 8, userInfo: [NSLocalizedDescriptionKey: "Could not encode the locked photo."])
    }
    return "data:image/jpeg;base64," + data.base64EncodedString()
  }

  private static func stretch(_ image: UIImage, size: Int) throws -> CGImage {
    let upright = image.normalizedUp()
    guard let cg = upright.cgImage else {
      throw NSError(domain: "ScrimMoGe", code: 9, userInfo: [NSLocalizedDescriptionKey: "Could not decode the locked photo."])
    }
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
      throw NSError(domain: "ScrimMoGe", code: 10, userInfo: [NSLocalizedDescriptionKey: "Could not resize the locked photo."])
    }
    ctx.interpolationQuality = .high
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: size, height: size))
    guard let out = ctx.makeImage() else {
      throw NSError(domain: "ScrimMoGe", code: 10, userInfo: [NSLocalizedDescriptionKey: "Could not resize the locked photo."])
    }
    return out
  }

  private static func bgraBuffer(_ image: CGImage) throws -> CVPixelBuffer {
    var pb: CVPixelBuffer?
    let attrs: [String: Any] = [
      kCVPixelBufferCGImageCompatibilityKey as String: true,
      kCVPixelBufferCGBitmapContextCompatibilityKey as String: true,
    ]
    let status = CVPixelBufferCreate(kCFAllocatorDefault, image.width, image.height, kCVPixelFormatType_32BGRA, attrs as CFDictionary, &pb)
    guard status == kCVReturnSuccess, let buffer = pb else {
      throw NSError(domain: "ScrimMoGe", code: 11, userInfo: [NSLocalizedDescriptionKey: "Could not allocate the model input."])
    }
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    let ctx = CGContext(
      data: CVPixelBufferGetBaseAddress(buffer),
      width: image.width,
      height: image.height,
      bitsPerComponent: 8,
      bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
      space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    )
    ctx?.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    return buffer
  }

  /// Lossless 504×504 RGB normal map. Unit (nx, ny, nz) packed into [0, 255].
  private static func normalPNGDataURL(_ normal: [Float], size: Int) throws -> String {
    var rgba = [UInt8](repeating: 0, count: size * size * 4)
    for i in 0..<(size * size) {
      var nx = normal[i * 3]
      var ny = normal[i * 3 + 1]
      var nz = normal[i * 3 + 2]
      let len = max(sqrt(nx * nx + ny * ny + nz * nz), 1e-6)
      nx /= len; ny /= len; nz /= len
      rgba[i * 4] = UInt8(max(0, min(255, Int((nx * 0.5 + 0.5) * 255.0 + 0.5))))
      rgba[i * 4 + 1] = UInt8(max(0, min(255, Int((ny * 0.5 + 0.5) * 255.0 + 0.5))))
      rgba[i * 4 + 2] = UInt8(max(0, min(255, Int((nz * 0.5 + 0.5) * 255.0 + 0.5))))
      rgba[i * 4 + 3] = 255
    }
    return try pngDataURL(rgba: rgba, width: size, height: size)
  }

  /// Metric depth → closeness, packed as 16-bit RG so the existing shader can read it.
  /// Near surfaces are bright, matching the LiDAR disparity maps.
  private static func depthPNGDataURL(_ depth: [Float], mask: [Float], size: Int) throws -> String {
    var valid: [Float] = []
    valid.reserveCapacity(depth.count)
    for i in depth.indices where mask[i] > 0.5 && depth[i].isFinite && depth[i] > 0.01 {
      valid.append(depth[i])
    }
    guard !valid.isEmpty else {
      throw NSError(domain: "ScrimMoGe", code: 12, userInfo: [NSLocalizedDescriptionKey: "MoGe-2 returned an empty depth map."])
    }
    valid.sort()
    let lo = valid[Int(Float(valid.count - 1) * 0.02)]
    let hi = valid[Int(Float(valid.count - 1) * 0.98)]
    let span = max(hi - lo, 1e-4)
    var rgba = [UInt8](repeating: 0, count: size * size * 4)
    for i in depth.indices {
      let d = depth[i]
      let closeness: Float
      if d.isFinite && d > 0.01 {
        closeness = 1 - min(1, max(0, (d - lo) / span))
      } else {
        closeness = 0
      }
      let n = UInt16(max(0, min(65535, Int(closeness * 65535.0))))
      rgba[i * 4] = UInt8(n >> 8)
      rgba[i * 4 + 1] = UInt8(n & 255)
      rgba[i * 4 + 2] = 0
      rgba[i * 4 + 3] = 255
    }
    return try pngDataURL(rgba: rgba, width: size, height: size)
  }

  private static func pngDataURL(rgba: [UInt8], width: Int, height: Int) throws -> String {
    var pixels = rgba
    guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = pixels.withUnsafeMutableBytes({
            CGContext(data: $0.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
          }),
          let cg = ctx.makeImage(),
          let png = UIImage(cgImage: cg).pngData()
    else {
      throw NSError(domain: "ScrimMoGe", code: 13, userInfo: [NSLocalizedDescriptionKey: "Could not encode the geometry maps."])
    }
    return "data:image/png;base64," + png.base64EncodedString()
  }
}

private extension UIImage {
  func normalizedUp() -> UIImage {
    guard imageOrientation != .up else { return self }
    let renderer = UIGraphicsImageRenderer(size: size)
    return renderer.image { _ in draw(in: CGRect(origin: .zero, size: size)) }
  }
}
