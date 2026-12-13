import AppKit
import SwiftUI

extension Color {
    /// The same light and dark warning swatches for the shell and connection status.
    static let warningTint = Color(nsColor: NSColor(name: nil) { appearance in
        let dark = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        return NSColor(srgbRed: 1, green: (dark ? 146 : 141) / 255,
                       blue: (dark ? 48 : 40) / 255, alpha: 1)
    })
}
