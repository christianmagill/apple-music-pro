import CoreGraphics
import Foundation
import ImageIO

// Artwork on disk is always .jpg keyed on the album's persistent ID.
func findArtworkPath(albumId: String, artworkDir: String) -> String? {
    let jpgPath = "\(artworkDir)/\(albumId).jpg"
    if FileManager.default.fileExists(atPath: jpgPath) { return jpgPath }
    return nil
}

// Decode embedded album art, downscale to fit `maxDimension`, and re-encode as
// JPEG — all via ImageIO / CoreGraphics, no AppKit (NSImage would boot the whole
// AppKit graphics stack). Returns the original bytes unchanged on any failure.
func resizeImageData(_ imageData: Data, maxDimension: CGFloat) -> Data {
    guard let source = CGImageSourceCreateWithData(imageData as CFData, nil) else {
        return imageData
    }
    // A thumbnail with a max pixel size decodes and downscales in one pass,
    // preserving aspect ratio. It caps the largest side at maxDimension and
    // never upscales a smaller image (matching the previous NSImage behavior).
    let options: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true, // honor EXIF orientation
        kCGImageSourceThumbnailMaxPixelSize: Int(maxDimension),
    ]
    guard let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
        return imageData
    }

    let out = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(out as CFMutableData, "public.jpeg" as CFString, 1, nil) else {
        return imageData
    }
    CGImageDestinationAddImage(dest, thumbnail, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return imageData }
    return out as Data
}
