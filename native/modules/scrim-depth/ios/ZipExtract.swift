import Foundation
import zlib

/// Minimal ZIP reader for the on-demand MoGe-2 `.mlpackage.zip`.
/// Handles stored and deflated entries. No third-party unzip dependency.
enum ZipExtract {
  static func unzip(archive: URL, to destination: URL) throws {
    let data = try Data(contentsOf: archive)
    try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
    var offset = 0
    let bytes = [UInt8](data)
    while offset + 30 <= bytes.count {
      let sig = u32(bytes, offset)
      if sig == 0x02014b50 || sig == 0x06054b50 { break } // central directory / end
      guard sig == 0x04034b50 else {
        throw NSError(domain: "ScrimZip", code: 1, userInfo: [NSLocalizedDescriptionKey: "The model archive is not a valid zip."])
      }
      let flags = u16(bytes, offset + 6)
      let method = u16(bytes, offset + 8)
      let compSize = Int(u32(bytes, offset + 18))
      let uncompSize = Int(u32(bytes, offset + 22))
      let nameLen = Int(u16(bytes, offset + 26))
      let extraLen = Int(u16(bytes, offset + 28))
      let nameStart = offset + 30
      let dataStart = nameStart + nameLen + extraLen
      guard nameStart + nameLen <= bytes.count else {
        throw NSError(domain: "ScrimZip", code: 2, userInfo: [NSLocalizedDescriptionKey: "The model archive is truncated."])
      }
      let name = String(bytes: bytes[nameStart..<(nameStart + nameLen)], encoding: .utf8) ?? ""
      if (flags & 0x08) != 0 && compSize == 0 {
        throw NSError(domain: "ScrimZip", code: 3, userInfo: [NSLocalizedDescriptionKey: "The model archive uses an unsupported zip data descriptor."])
      }
      guard dataStart + compSize <= bytes.count else {
        throw NSError(domain: "ScrimZip", code: 4, userInfo: [NSLocalizedDescriptionKey: "The model archive ended early."])
      }
      if !name.isEmpty && !name.contains("..") && !name.hasPrefix("__MACOSX") {
        let outURL = destination.appendingPathComponent(name)
        if name.hasSuffix("/") {
          try FileManager.default.createDirectory(at: outURL, withIntermediateDirectories: true)
        } else {
          try FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
          let payload = Data(bytes[dataStart..<(dataStart + compSize)])
          let raw: Data
          if method == 0 {
            raw = payload
          } else if method == 8 {
            raw = try inflateRaw(payload, expected: uncompSize)
          } else {
            throw NSError(domain: "ScrimZip", code: 5, userInfo: [NSLocalizedDescriptionKey: "The model archive uses an unsupported compression method."])
          }
          try raw.write(to: outURL, options: .atomic)
        }
      }
      offset = dataStart + compSize
    }
  }

  private static func inflateRaw(_ input: Data, expected: Int) throws -> Data {
    var stream = z_stream()
    var status = inflateInit2_(&stream, -MAX_WBITS, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
    guard status == Z_OK else {
      throw NSError(domain: "ScrimZip", code: 6, userInfo: [NSLocalizedDescriptionKey: "Could not start zlib inflate."])
    }
    defer { inflateEnd(&stream) }
    var output = Data(count: max(expected, input.count * 2))
    var written = 0
    try input.withUnsafeBytes { src in
      guard let srcBase = src.bindMemory(to: Bytef.self).baseAddress else {
        throw NSError(domain: "ScrimZip", code: 8, userInfo: [NSLocalizedDescriptionKey: "The model archive entry is empty."])
      }
      stream.next_in = UnsafeMutablePointer<Bytef>(mutating: srcBase)
      stream.avail_in = uInt(input.count)
      while true {
        if written == output.count { output.count += max(expected / 2, 64 * 1024) }
        let chunk = output.count - written
        let produced: Int = try output.withUnsafeMutableBytes { dst in
          guard let dstBase = dst.bindMemory(to: Bytef.self).baseAddress else {
            throw NSError(domain: "ScrimZip", code: 9, userInfo: [NSLocalizedDescriptionKey: "Could not allocate unzip output."])
          }
          stream.next_out = dstBase.advanced(by: written)
          stream.avail_out = uInt(chunk)
          status = inflate(&stream, Z_NO_FLUSH)
          if status != Z_OK && status != Z_STREAM_END {
            throw NSError(domain: "ScrimZip", code: 7, userInfo: [NSLocalizedDescriptionKey: "Could not unzip the model archive."])
          }
          return chunk - Int(stream.avail_out)
        }
        written += produced
        if status == Z_STREAM_END { break }
        if produced == 0 && stream.avail_in == 0 { break }
      }
    }
    output.count = written
    return output
  }

  private static func u16(_ b: [UInt8], _ i: Int) -> UInt16 {
    UInt16(b[i]) | (UInt16(b[i + 1]) << 8)
  }
  private static func u32(_ b: [UInt8], _ i: Int) -> UInt32 {
    UInt32(b[i]) | (UInt32(b[i + 1]) << 8) | (UInt32(b[i + 2]) << 16) | (UInt32(b[i + 3]) << 24)
  }
}
