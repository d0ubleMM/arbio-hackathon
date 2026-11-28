// Build locally with swiftc -O. Input and recognized text remain in memory on this machine.
// Only the single verdict is returned on stdout.
import Foundation
import Vision
import ImageIO

let safeLabels: Set<String> = [
    "off", "on", "open", "closed", "auto", "manual", "mode", "heat", "heating", "cool", "cold",
    "warm", "hot", "temperature", "temp", "set", "current", "target", "room", "thermostat",
    "heizung", "ein", "aus", "an", "auf", "zu", "ist", "soll", "heizen", "kalt", "temperatur",
    "internet", "power", "dsl", "wlan", "wifi", "wi-fi", "lan", "online", "offline", "status",
    "red", "blue", "green", "rot", "blau", "grün", "green", "bar", "eco", "min", "max",
    "battery", "batterie", "low", "error", "fehler", "störung", "frost", "frostschutz",
    "display", "tado", "honeywell", "bosch", "danfoss", "heimeier", "eberle", "vaillant",
    "c", "f", "°", "°c", "°f", "%", "a", "b"
]
let reading = try! NSRegularExpression(pattern: #"^(?:[+-]?[0-9]{1,3}(?:[,.][0-9])?(?:°?[cf]|°|%|bar)?|[ef][.]?[0-9]{1,2})$"#)
func deviceLabel(_ text: String) -> Bool {
    let parts = text.lowercased().split(whereSeparator: { $0.isWhitespace || $0 == ":" }).map(String.init)
    return !parts.isEmpty && text.filter({ $0.isNumber }).count <= 3 && parts.allSatisfy { word in
        safeLabels.contains(word) || reading.firstMatch(in: word, range: NSRange(word.startIndex..., in: word)) != nil
    }
}

func screen() throws -> Bool {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard data.count <= 400_000,
          let imageSource = CGImageSourceCreateWithData(data as CFData, nil),
          let attrs = CGImageSourceCopyPropertiesAtIndex(imageSource, 0, nil) as? [CFString: Any],
          let width = attrs[kCGImagePropertyPixelWidth] as? Int,
          let height = attrs[kCGImagePropertyPixelHeight] as? Int,
          width > 0, height > 0, max(width,height) <= 1280, width * height <= 1_000_000 else { return false }
    let face = VNDetectFaceRectanglesRequest()
    let person = VNDetectHumanRectanglesRequest()
    person.upperBodyOnly = true
    let codes = VNDetectBarcodesRequest()
    let letters = VNRecognizeTextRequest()
    letters.recognitionLevel = .fast
    letters.usesLanguageCorrection = false
    letters.recognitionLanguages = ["en-US", "de-DE"]
    // Keep the command-line helper independent of ANE compilation and per-user GPU services.
    let requests: [VNRequest] = [face, person, codes, letters]
    for request in requests { request.usesCPUOnly = true }
    try VNImageRequestHandler(data: data, options: [:]).perform(requests)
    guard let faces = face.results, let people = person.results, let barcodes = codes.results,
          let lines = letters.results, faces.isEmpty, people.isEmpty, barcodes.isEmpty else { return false }
    return lines.allSatisfy { line in
        guard let best = line.topCandidates(1).first, best.confidence >= 0.5 else { return false }
        return deviceLabel(best.string)
    }
}
do { print(try screen() ? "allow" : "hold") }
catch { print("unavailable") }
