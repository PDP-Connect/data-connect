// Prints the texts on a picture of the screen with the middle of each, in points.
import AppKit
import Vision
let img = NSImage(contentsOfFile: CommandLine.arguments[1])!
let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil)!
let scale = CGFloat(cg.width) / NSScreen.main!.frame.width
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
try VNImageRequestHandler(cgImage: cg).perform([req])
for o in req.results ?? [] {
  let b = o.boundingBox
  let x = b.midX * CGFloat(cg.width) / scale
  let y = (1 - b.midY) * CGFloat(cg.height) / scale
  print("\(Int(x)),\(Int(y))\t\(o.topCandidates(1).first?.string ?? "")")
}
