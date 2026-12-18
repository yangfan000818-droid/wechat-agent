import CoreGraphics
import Foundation
import ImageIO
import Vision

struct Bounds: Decodable {
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

struct InputItem: Decodable {
    let index: Int
    let bounds: Bounds
}

struct InputPayload: Decodable {
    let rootBounds: Bounds
    let listBounds: Bounds?
    let items: [InputItem]
}

struct OutputItem: Encodable {
    let index: Int
    let isSelf: Bool
    let sender: String
}

func loadCGImage(at path: String) -> CGImage? {
    let url = URL(fileURLWithPath: path)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

func detectGreenBubble(in image: CGImage, rect: CGRect) -> Bool {
    let w = Int(rect.width)
    let h = Int(rect.height)
    guard w >= 4, h >= 4, let cropped = image.cropping(to: rect) else { return false }

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bytesPerRow = w * 4
    var pixels = [UInt8](repeating: 0, count: h * bytesPerRow)
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue

    guard let ctx = CGContext(
        data: &pixels,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: bytesPerRow,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return false
    }

    ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: w, height: h))

    var total = 0
    var greenHits = 0
    let stepX = max(1, w / 24)
    let stepY = max(1, h / 16)

    var y = 0
    while y < h {
        var x = 0
        while x < w {
            let off = y * bytesPerRow + x * 4
            let r = Int(pixels[off])
            let g = Int(pixels[off + 1])
            let b = Int(pixels[off + 2])
            total += 1
            if g > r + 18 && g > b + 35 && g > 140 {
                greenHits += 1
            }
            x += stepX
        }
        y += stepY
    }

    guard total > 0 else { return false }
    return Double(greenHits) / Double(total) >= 0.12
}

func upscale2x(_ image: CGImage) -> CGImage? {
    let w = image.width * 2
    let h = image.height * 2
    guard w > 0, h > 0 else { return nil }
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w * 4,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return nil
    }
    ctx.interpolationQuality = .high
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    return ctx.makeImage()
}

func recognizeNickname(in image: CGImage, rect: CGRect) -> String {
    guard rect.width >= 8, rect.height >= 6, let cropped = image.cropping(to: rect) else {
        return ""
    }
    let target = upscale2x(cropped) ?? cropped

    var recognized = ""
    let request = VNRecognizeTextRequest { req, err in
        if err != nil { return }
        guard let obs = req.results as? [VNRecognizedTextObservation], !obs.isEmpty else { return }
        let sorted = obs.sorted { a, b in
            if abs(a.boundingBox.midY - b.boundingBox.midY) > 0.15 {
                return a.boundingBox.midY > b.boundingBox.midY
            }
            return a.boundingBox.minX < b.boundingBox.minX
        }
        if let top = sorted.first?.topCandidates(1).first {
            recognized = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = false

    let handler = VNImageRequestHandler(cgImage: target, options: [:])
    do {
        try handler.perform([request])
    } catch {
        return ""
    }
    return recognized
}

func main() -> Int32 {
    let args = CommandLine.arguments
    guard args.count >= 3 else {
        FileHandle.standardError.write(Data("Usage: ocr-senders <pngPath> <itemsJsonPath>\n".utf8))
        return 1
    }

    let pngPath = args[1]
    let jsonPath = args[2]

    guard let image = loadCGImage(at: pngPath) else {
        FileHandle.standardError.write(Data("Failed to load PNG: \(pngPath)\n".utf8))
        return 1
    }

    guard let jsonData = try? Data(contentsOf: URL(fileURLWithPath: jsonPath)),
          let payload = try? JSONDecoder().decode(InputPayload.self, from: jsonData)
    else {
        FileHandle.standardError.write(Data("Failed to decode JSON: \(jsonPath)\n".utf8))
        return 1
    }

    let imgW = Double(image.width)
    let imgH = Double(image.height)
    let rootW = payload.rootBounds.w > 0 ? payload.rootBounds.w : imgW
    let rootH = payload.rootBounds.h > 0 ? payload.rootBounds.h : imgH
    let sx = imgW / rootW
    let sy = imgH / rootH

    let clipMinY = payload.listBounds.map { max(0.0, ($0.y - payload.rootBounds.y) * sy) } ?? 0.0
    let clipMaxY = payload.listBounds.map { min(imgH, ($0.y - payload.rootBounds.y + $0.h) * sy) } ?? imgH

    var results: [OutputItem] = []

    for item in payload.items {
        let b = item.bounds
        let rawRx = (b.x - payload.rootBounds.x) * sx
        let rawRy = (b.y - payload.rootBounds.y) * sy
        let rawRw = b.w * sx
        let rawRh = b.h * sy

        let rx = max(0.0, rawRx)
        let ry = max(clipMinY, rawRy)
        let rx2 = min(imgW, rawRx + rawRw)
        let ry2 = min(clipMaxY, rawRy + rawRh)
        let rw = rx2 - rx
        let rh = ry2 - ry

        if rw < 40 || rh < 8 {
            results.append(OutputItem(index: item.index, isSelf: false, sender: ""))
            continue
        }

        let greenX = rx + rw * 0.62
        let greenW = max(0.0, min(imgW, rx + rw * 0.88) - greenX)
        let topInset = rawRy < clipMinY ? 2.0 * sy : min(18.0 * sy, rh * 0.25)
        let greenTop = ry + topInset
        let greenBot = ry + max(topInset + 4.0, rh - 6.0 * sy)
        let greenH = max(0.0, min(ry2, greenBot) - greenTop)
        let greenRect = CGRect(x: greenX, y: greenTop, width: greenW, height: greenH).integral

        if detectGreenBubble(in: image, rect: greenRect) {
            results.append(OutputItem(index: item.index, isSelf: true, sender: ""))
            continue
        }

        // Only OCR nickname when the top of the item is visible inside the message pane
        if rawRy < clipMinY - 4.0 * sy || rh < 24 {
            results.append(OutputItem(index: item.index, isSelf: false, sender: ""))
            continue
        }

        let nickX = rx + 46.0 * sx
        let nickY = rawRy
        let nickW = min(imgW - nickX, max(80.0 * sx, rw * 0.55))
        let nickH = min(clipMaxY - nickY, min(26.0 * sy, rawRh * 0.5))
        let nickRect = CGRect(x: nickX, y: nickY, width: max(0.0, nickW), height: max(0.0, nickH)).integral

        let sender = recognizeNickname(in: image, rect: nickRect)
        results.append(OutputItem(index: item.index, isSelf: false, sender: sender))
    }

    let encoder = JSONEncoder()
    if let outData = try? encoder.encode(results), let str = String(data: outData, encoding: .utf8) {
        print(str)
        return 0
    }
    return 1
}

exit(main())
