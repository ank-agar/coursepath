import AppKit

guard CommandLine.arguments.count == 2 else { exit(1) }
let destination = CommandLine.arguments[1]
let size = NSSize(width: 1024, height: 1024)
let image = NSImage(size: size)

image.lockFocus()
let background = NSBezierPath(roundedRect: NSRect(x: 56, y: 56, width: 912, height: 912), xRadius: 210, yRadius: 210)
NSColor(calibratedRed: 0.965, green: 0.965, blue: 0.95, alpha: 1).setFill()
background.fill()

let page = NSBezierPath(roundedRect: NSRect(x: 250, y: 205, width: 524, height: 614), xRadius: 68, yRadius: 68)
NSColor.white.setFill()
page.fill()
NSColor(calibratedWhite: 0.78, alpha: 1).setStroke()
page.lineWidth = 16
page.stroke()

let blue = NSColor(calibratedRed: 0.184, green: 0.435, blue: 0.929, alpha: 1)
let green = NSColor(calibratedRed: 0.20, green: 0.55, blue: 0.35, alpha: 1)
for index in 0..<5 {
    let x = 310 + CGFloat(index) * 84
    let segment = NSBezierPath(roundedRect: NSRect(x: x, y: 350, width: 62, height: 34), xRadius: 12, yRadius: 12)
    (index < 3 ? green : NSColor(calibratedWhite: 0.84, alpha: 1)).setFill()
    segment.fill()
}

let titleLine = NSBezierPath(roundedRect: NSRect(x: 310, y: 665, width: 300, height: 42), xRadius: 14, yRadius: 14)
blue.setFill()
titleLine.fill()
let shortLine = NSBezierPath(roundedRect: NSRect(x: 310, y: 580, width: 210, height: 25), xRadius: 10, yRadius: 10)
NSColor(calibratedWhite: 0.72, alpha: 1).setFill()
shortLine.fill()
image.unlockFocus()

guard let tiff = image.tiffRepresentation,
      let bitmap = NSBitmapImageRep(data: tiff),
      let png = bitmap.representation(using: .png, properties: [:]) else { exit(2) }
try png.write(to: URL(fileURLWithPath: destination))
