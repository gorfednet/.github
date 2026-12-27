import AVFoundation
import ImageIO

/// What `ios-safari-edges.mjs` judges, as plain bytes: width and height as 32-bit integers, then the colours.
/// Of a screenshot (.png) every pixel, four bytes each. Of a movie, for every frame, three bytes a row:
/// the middle value of the leftmost 2% of the screen.
let file = URL(fileURLWithPath: CommandLine.arguments[1])
func say(_ width: Int, _ height: Int) {
  for value in [UInt32(width), UInt32(height)] { withUnsafeBytes(of: value.littleEndian) { FileHandle.standardOutput.write(Data($0)) } }
}

if file.pathExtension == "png" {
  let picture = CGImageSourceCreateImageAtIndex(CGImageSourceCreateWithURL(file as CFURL, nil)!, 0, nil)!
  let (width, height) = (picture.width, picture.height)
  // In the picture's own colour space, so no colour is converted.
  let canvas = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
    space: picture.colorSpace!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
  canvas.draw(picture, in: CGRect(x: 0, y: 0, width: width, height: height))
  say(width, height)
  FileHandle.standardOutput.write(Data(bytes: canvas.data!, count: width * height * 4))
  exit(0)
}

let movie = AVURLAsset(url: file)
let reader = try AVAssetReader(asset: movie)
let output = AVAssetReaderTrackOutput(track: movie.tracks(withMediaType: .video)[0],
  outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
reader.add(output)
reader.startReading()
var said = false
while let sample = output.copyNextSampleBuffer() {
  guard let image = CMSampleBufferGetImageBuffer(sample) else { continue }
  CVPixelBufferLockBaseAddress(image, .readOnly)
  let (width, height, stride) = (CVPixelBufferGetWidth(image), CVPixelBufferGetHeight(image), CVPixelBufferGetBytesPerRow(image))
  let pixels = CVPixelBufferGetBaseAddress(image)!.assumingMemoryBound(to: UInt8.self)
  if !said {
    said = true
    say(width, height)
  }
  let across = max(1, width / 50)
  var rows = Data(capacity: height * 3)
  for y in 0..<height {
    for channel in [2, 1, 0] {
      rows.append((0..<across).map { pixels[y * stride + $0 * 4 + channel] }.sorted()[across / 2])
    }
  }
  FileHandle.standardOutput.write(rows)
  CVPixelBufferUnlockBaseAddress(image, .readOnly)
}
if reader.status != .completed { fatalError("the movie could not be read: \(String(describing: reader.error))") }
