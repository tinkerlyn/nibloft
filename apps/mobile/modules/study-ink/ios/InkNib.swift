import PencilKit

/// How wide PencilKit paints a stroke point. The canonical format stores the painted ("observed") diameter, which
/// the web and our portable outline draw as a round nib; PencilKit does not paint a point at its stored size.
///
/// Measured on screen with iPadOS 26 PencilKit (the check `fidelity` in StudyInkChecks.swift re-measures it on every
/// `ios:ink-check`): pen and monoline paint 2 × size − 4 points from a size of about 2.5 up, tapering to nothing at
/// 1.6; a marker paints about half its size; a pencil about 1.7 × its size; a fountain pen about half its size across
/// the nib (more along it). Force and altitude do not change the painted width: PencilKit folds pressure into the
/// stored size while the Pencil is down. Before this mapping a pen point stored at size 2.7 was painted 1.4 points
/// wide while writing and 2.7 points wide once committed.
enum InkNib {
  /// (stored size, painted diameter) in points, increasing; beyond the last pair the line continues with `slope`.
  private struct Curve {
    let table: [(size: Double, painted: Double)]
    let slope: Double

    func painted(_ size: Double) -> Double {
      guard size.isFinite, size > table[0].size else { return table[0].painted }
      for (a, b) in zip(table, table.dropFirst()) where size <= b.size {
        return a.painted + (b.painted - a.painted) * (size - a.size) / (b.size - a.size)
      }
      let last = table[table.count - 1]
      return last.painted + (size - last.size) * slope
    }

    func size(_ painted: Double) -> Double {
      guard painted.isFinite, painted > table[0].painted else { return table[0].size }
      for (a, b) in zip(table, table.dropFirst()) where painted <= b.painted {
        guard b.painted > a.painted else { continue }
        return a.size + (b.size - a.size) * (painted - a.painted) / (b.painted - a.painted)
      }
      let last = table[table.count - 1]
      return last.size + (painted - last.painted) / slope
    }
  }

  private static let pen = Curve(table: [(1.6, 0), (1.75, 0.086), (2, 0.312), (2.25, 0.635), (2.5, 1), (3, 2)], slope: 2)
  private static let marker = Curve(table: [(1.75, 0), (2, 0.6), (2.5, 1.75), (6, 2.6), (8, 3.8)], slope: 0.505)
  private static let pencil = Curve(table: [(0, 0), (1, 0.93), (2, 3.19)], slope: 1.72)
  private static let fountain = Curve(table: [(2, 0.3), (4, 1)], slope: 0.5)

  private static func curve(_ ink: PKInk.InkType) -> Curve {
    switch ink {
    case .marker: marker
    case .pencil: pencil
    case .fountainPen: fountain
    default: pen
    }
  }

  static func renderedDiameter(_ point: PKStrokePoint, ink: PKInk.InkType) -> Double {
    renderedDiameter(size: PencilInk.diameter(point), ink: ink)
  }

  /// The diameter PencilKit paints for a point of this stored size.
  static func renderedDiameter(size: Double, ink: PKInk.InkType) -> Double { curve(ink).painted(size) }

  /// The stored size that PencilKit paints `rendered` points wide. Force and altitude are kept on the point only.
  static func nativeSize(rendered: Double, ink: PKInk.InkType, force: Double = 1, altitude: Double = .pi / 2) -> Double {
    curve(ink).size(max(0, rendered))
  }

  /// The tool width whose points PencilKit paints `rendered` points wide at a nominal force. PencilKit stores a
  /// point of a firm stroke at about the tool's width, so this is the same mapping as for a point.
  static func nativeWidth(rendered: Double, ink: PKInk.InkType) -> Double { nativeSize(rendered: rendered, ink: ink) }
}
