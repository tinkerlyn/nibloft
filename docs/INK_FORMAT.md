# Nibloft ink stroke format v1

A binary value contains one stroke. The enclosing sync item supplies its ID and ordering. The value carries neither an ID nor page metadata. Store the bytes as
immutable data. A move, recolor, or other edit replaces the value for the same ID. Partial erasure can replace it with a list of new items whose IDs the caller
assigns.

The normative v1 wire rules below define both valid input and canonical output. Each quantized stroke has one encoding. This lets clients hash the bytes and
retry a write with the same value.

## Coordinate space and logical fields

Ink units use a top-left origin, with x growing right and y growing down. The reference width is 1,000 units. The page aspect ratio determines its height.
Nibloft's portrait presets are A4 at 1,414.2 units tall and US Letter at 1,000 × 11 / 8.5 units tall (about 1,294.118). A whiteboard chooses an arbitrary origin
and can use negative coordinates. The wire limits apply to all surfaces. Strokes can extend across sheet edges. A page renderer can clip to the sheet.

A logical stroke has an `ink` string, a `color` token or RGBA hex string, a nominal `width` in ink units, a `blend` mode, an epoch timestamp `t0` in integer
milliseconds, optional unsigned integers `group` and `seed`, and an ordered array `points`. Group IDs can identify strokes intended to share a wet-compositing
layer, including group zero. The seed can carry texture engine data, including seed zero. A missing group or seed is distinct from zero.

A point has numeric `x` and `y`, observed width `w`, and integer elapsed milliseconds `dt` from `t0`. Time is nondecreasing. The first point may have a nonzero
offset. Each optional channel (`force`, `altitude`, `azimuth`) is an unsigned integer byte in the logical stroke. Each channel is either present at every point
or absent at every point.

## Byte layout

Tables list fields in wire order. `U` means an unsigned base-128 varint. `Z` means a signed integer mapped to `U` with zig-zag. All other fields identify their
byte count explicitly.

| Field         | Encoding                         | Meaning                                     |
| ------------- | -------------------------------- | ------------------------------------------- |
| Magic         | 2 bytes `4e 49`                  | ASCII `NI`                                  |
| Major version | 1 byte `01`                      | This document defines v1                    |
| Flags         | 1 byte                           | See flag allocation below                   |
| Ink           | 1-byte code and optional payload | See ink codes below                         |
| Color         | 1-byte code and optional payload | See color codes below                       |
| Nominal width | U                                | Width ticks, 20 per ink unit                |
| Group         | U, when flag 3 is set            | Unsigned 32-bit group ID                    |
| Start time    | U                                | Milliseconds since 1970-01-01T00:00:00Z     |
| Seed          | U, when flag 4 is set            | Unsigned 32-bit texture seed                |
| Point count   | U                                | From 1 to 20,000 inclusive                  |
| Points        | Exactly the point count          | Point records below, with no trailing bytes |

| Flag bit | Mask | Meaning when set                                                                       |
| -------- | ---- | -------------------------------------------------------------------------------------- |
| 0        | `01` | Every point has force                                                                  |
| 1        | `02` | Every point has altitude                                                               |
| 2        | `04` | Every point has azimuth                                                                |
| 3        | `08` | Header has a group                                                                     |
| 4        | `10` | Header has a seed                                                                      |
| 5        | `20` | Multiply blend. An unset bit means normal blend                                        |
| 6        | `40` | Every observed width equals the nominal width in ticks. Omit all observed-width deltas |
| 7        | `80` | Reserved and must be zero                                                              |

### Ink codes

| Code (hex) | Meaning                                                                                 |
| ---------- | --------------------------------------------------------------------------------------- |
| `00`       | `pen`                                                                                   |
| `01`       | `monoline`                                                                              |
| `02`       | `fountain`                                                                              |
| `03`       | `pencil`                                                                                |
| `04`       | `marker`                                                                                |
| `05`       | `highlighter`                                                                           |
| `ff`       | Extended name. One unsigned length byte from 1 to 64, followed by that many UTF-8 bytes |

All other ink codes are invalid in v1. The extended name holds a nonempty sequence of Unicode scalars in standard, shortest-form UTF-8. Reject malformed
sequences, surrogate scalars and values above U+10FFFF. Preserve the exact scalar sequence including case, with no normalization or trimming. The six
short-coded names must use their short codes. Other names round-trip exactly and render as `pen`.

### Color codes

| Code (hex) | Value                                            | Light          | Dark           |
| ---------- | ------------------------------------------------ | -------------- | -------------- |
| `00`       | Literal RGBA. Four raw bytes in R, G, B, A order | Authored value | Authored value |
| `01`       | `default`                                        | `#202124ff`    | `#eceef2ff`    |
| `02`       | `red`                                            | `#b42318ff`    | `#ff8a80ff`    |
| `03`       | `blue`                                           | `#175cd3ff`    | `#84adffff`    |
| `04`       | `green`                                          | `#067647ff`    | `#75e0a7ff`    |
| `05`       | `yellow`                                         | `#facc1566`    | `#facc1566`    |

All other color codes are invalid in v1. Literal color is authored for light paper as non-premultiplied sRGB plus alpha (0 transparent, 255 opaque). Decoded
JSON uses lowercase `#rrggbbaa`. Encoders may also accept uppercase hex digits. A literal RGBA stays literal even if it equals a palette swatch. Token spelling
is lowercase.

### Point records

Coordinates are stored in coordinate ticks of 1/10 ink unit (scale 10 per unit). Widths are stored in width ticks of 1/20 ink unit (scale 20 per unit), including
the nominal width in the header. A decoder reports x = ticks / 10, y = ticks / 10 and w = ticks / 20, each one binary64 division with no other arithmetic.

Initialize the running state to x = 0 ticks, y = 0 ticks, w = the nominal width in ticks, and dt = 0 milliseconds. Quantize absolute geometry before taking
differences. Each record updates the state, then emits a point using the updated values.

| Field                | Encoding                   | Meaning                                                                                   |
| -------------------- | -------------------------- | ----------------------------------------------------------------------------------------- |
| X delta              | Z                          | Add to the previous x in coordinate ticks                                                 |
| Y delta              | Z                          | Add to the previous y in coordinate ticks                                                 |
| Observed width delta | Z, when flag 6 is clear    | Add to the previous w in width ticks. With flag 6 set, w stays equal to the nominal width |
| Time delta           | U                          | Add to the previous dt in milliseconds                                                    |
| Force                | 1 byte, when flag 0 is set | Normalized force mapped to 0–255                                                          |
| Altitude             | 1 byte, when flag 1 is set | From 0 (flat) through 255 (perpendicular)                                                 |
| Azimuth              | 1 byte, when flag 2 is set | Angle in 256 uniform steps per full turn, wrapping from 255 to 0                          |

With constant nominal width and small deltas, the point payload is three bytes per point without optional channels. An explicit width delta adds one byte while
it remains between −64 and +63 ticks. Flag 6 must be set exactly when all observed width ticks equal the nominal width ticks. A stroke with a constant observed
width different from nominal still uses width deltas.

### Integer coding, rounding, and limits

A `U` is a sequence of 7-bit groups, least-significant group first. Each byte carries its group in bits 0–6. Bit 7 is set precisely when another group follows.
The last group must be nonzero for a multi-byte value. For example, 0 is `00`, 127 is `7f`, and 128 is `80 01`. Use at most eight groups and enforce the field's
own maximum. A safe integer or unsigned integer type must cover intermediates. No 32-bit truncation is allowed for epoch timestamps.

For signed delta n, encode `2 × n` when n ≥ 0 and `−2 × n − 1` when n < 0. Decode even v as `v / 2` and odd v as `−(v + 1) / 2`. For example, deltas 0, −1, 1
and −2 encode as `00`, `01`, `02`, and `03`.

Geometry quantization uses nearest-integer rounding, with an exact half rounded away from zero (Swift's `.rounded(.toNearestOrAwayFromZero)`). Do not
implement it as floor(x + 0.5), which rounds the double just below one half up to one, or rely on an engine's `Math.round`. Multiply the input by the scale
(10 for coordinates, 20 for widths) with binary64 precision, round that product, then compute deltas in integer ticks. For example, 0.25 and −0.25 ink units on a coordinate axis become 3 and −3 ticks. Decode by dividing ticks
by the scale. Negative zero encodes as zero. Timestamp fields and logical channel bytes must already be integers.

| Quantity                                  | Allowed range                                                                          |
| ----------------------------------------- | -------------------------------------------------------------------------------------- |
| Encoded stroke                            | At most 384,000 bytes                                                                  |
| Point count                               | 1 to 20,000                                                                            |
| Extended ink name                         | 1 to 64 UTF-8 bytes                                                                    |
| Input x and y                             | Finite and within ±1,000,000 ink units                                                 |
| Reconstructed x and y                     | −10,000,000 to +10,000,000 ticks at 10 ticks per unit                                  |
| Coordinate delta                          | −20,000,000 to +20,000,000 ticks, and the resulting coordinate must stay in range      |
| Input nominal and observed widths         | Finite, greater than zero and at most 4,000 units, and must round to at least one tick |
| Reconstructed nominal and observed widths | 1 to 80,000 ticks at 20 ticks per unit                                                 |
| Width delta                               | −79,999 to +79,999 ticks, and the resulting width must stay in range                   |
| Group and seed                            | 0 to 4,294,967,295 inclusive                                                           |
| Start time t0                             | 0 to 9,007,199,254,740,991 inclusive (2⁵³ − 1)                                         |
| Point dt                                  | 0 to the smaller of 4,294,967,295 and (2⁵³ − 1) − t0, nondecreasing                    |
| Force, altitude and azimuth               | 0 to 255 inclusive                                                                     |

20,000 points cover about 83 seconds at 240 samples per second before resampling, well above the duration of normal handwriting gestures. The point cap bounds a
decoder's work even with a malformed count. A point needs at most 19 bytes (4 + 4 + 3 + 5 + 3), and the header fits in 100 bytes. The byte cap covers the worst
legal stroke and bounds input checks before parsing.

### Validation and versioning

Reject any buffer that violates these rules. Verify the major version before interpreting any v1 fields. A validator must parse exactly the same bytes and
enforce the same limits as a decoder. It can do so with a running point state and without allocating point objects. New wire layouts require a new major
version. V1 readers reject unknown major versions and reserved values. Extending the set of named inks within v1 uses the UTF-8 name representation.

The TypeScript decoder returns `{ ok: true, stroke }` or `{ ok: false, error: { code, offset } }`. The offset is a zero-based byte index, or the end of the
buffer on truncation. Validators return the same typed failure. Encounter order determines which error is reported if there are multiple problems. Other
implementations need only agree on validity and version rejection.

| Code                  | Conditions and offset                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `size_limit`          | Buffer exceeds the byte limit, offset 0                                                                                   |
| `truncated`           | The byte or bytes required by the current field are missing, offset at end of input                                       |
| `bad_magic`           | An unexpected magic byte, offset at that byte                                                                             |
| `unsupported_version` | Major version other than 1, offset 2                                                                                      |
| `invalid_flags`       | Reserved flag bit set, offset 3                                                                                           |
| `invalid_ink`         | Reserved ink code, invalid extension length, or invalid UTF-8, offset at the ink code                                     |
| `invalid_color`       | Reserved color code, offset at the color code                                                                             |
| `invalid_varint`      | Redundant zero final group or continued eighth group, offset at the varint start                                          |
| `out_of_range`        | An integer outside the field's range, at its start, or a reconstructed point outside its range, at the start of the point |
| `point_count`         | Count outside 1–20,000, including any value an eight-group varint can hold above 2⁵³ − 1, offset at the count            |
| `non_canonical`       | A short-coded ink spelled out, at the ink code, or unnecessary width deltas, at the flags byte                            |
| `trailing_bytes`      | Bytes left after the last point, offset at the first surplus byte                                                         |

For programmer input outside the stroke model, the TypeScript encoder reports numeric and field errors with `RangeError`. Base64 transport uses the standard
alphabet with required padding and zero padding bits. `base64ToBytes` returns `null` for invalid syntax or when the byte limit would be exceeded. Use
`validateStrokeBytes` to validate the decoded binary value.

## Coordinate conversions

### PencilKit or other page-point sample sources

Use unzoomed UIKit points, with the origin at the top left of the sheet, x to the right and y down. Remove the
view's scroll, zoom and sheet offset first. Let P be the positive, finite width of the sheet in these points, or a
fixed reference width for a board. One reference width is 1,000 ink units. Use points on both axes with the same
scale, independent of screen pixel density or sheet height.

Sample the visible parts of the PencilKit path. The mask is in path coordinates before the stroke transform. A
masked stroke may need one canonical stroke per disjoint visible range, preserving the original sample times. For
an unmasked stroke, the surface item's optional affine transform can carry `PKStroke.transform` directly: keep the
linear coefficients and multiply its translations by 1,000 / P. Keep the point data in path-local coordinates in
that case. On rebuild multiply those translations by P / 1,000 and pass the matrix to `PKStroke`. If flattening
instead, apply the transform to locations, directions and widths before encoding and leave the item transform
absent. A scalar diameter approximates a nonuniform nib or a nonuniformly scaled nib.

Pass samples shaped as `{ x, y, width, force?, altitude?, azimuth?, timeOffset? }` to `samplesToPoints`. Use the
observed diameter for `width`: the width PencilKit paints for the point, not the point's stored size. Take the
geometric mean of the width and height of a noncircular nib as its size first. PencilKit on iPadOS 26 paints a pen
or monoline point 2 × size − 4 points wide from a size of about 2.5 up (tapering to nothing near 1.6), a marker
about half its size from a size of about 3 up and never less than about 0.96 points (iPadOS 26.5), and a pencil
about 1.7 × its size; force and altitude do not change the painted width. The iPad
bridge keeps this mapping in `apps/mobile/modules/study-ink/ios/InkNib.swift`, and `pnpm ios:ink-check` measures
it again on screen. Use a single bridge convention for this conversion. Keep the selected tool's nominal width
separately, as the width the tool paints. A tool's width is not a point size for every ink: a monoline tool of
width W stores its points at W + 2 and so paints 2 × W, while the pen, pencil and marker store a firm stroke's
points at about the tool width (`InkNib.toolPainted`). When importing a stroke without its tool width, choose a
representative observed width for the nominal field and keep each sample's own diameter.

The iPad stores PencilKit's control points as the samples. PencilKit's path is a B-spline that runs near its
control points rather than through them; at Pencil sampling rates the difference is a small fraction of a point
(0.33 points for finger samples 10 points apart at 60 Hz), so nothing is resampled.

| Channel                    | Capture                                                                                  | Rebuild               |
| -------------------------- | ---------------------------------------------------------------------------------------- | --------------------- |
| x, y, observed width       | Multiply by 1,000 / P                                                                    | Multiply by P / 1,000 |
| timeOffset in seconds      | Round seconds × 1,000 to integer dt. A missing value carries the last dt, initially zero | dt / 1,000            |
| Force normalized to [0, 1] | Clamp to [0, 1], then round force × 255                                                  | byte / 255            |
| Altitude in radians        | Clamp to [0, π/2], divide by π/2, then multiply by 255 and round                         | (byte / 255) × π/2    |
| Azimuth in radians         | Wrap to [0, 2π), divide by 2π, then multiply by 256, round and take modulo 256           | (byte / 256) × 2π     |

Use the same half-away rounding above for timing and channels. Azimuth zero points along the positive x-axis and
grows toward positive y. Altitude is the angle above the drawing plane. If a source reports tilt from the normal,
use π/2 minus that tilt as altitude. Convert angles to radians first. If touch force has a device-specific scale,
divide by its known maximum before clipping, and recover native units with the same scale on rebuild. Supply each
optional channel for every point or omit it throughout. Force and direction are capture metadata. The observed
diameter determines canonical rendering.

Take `t0` from the stroke path's creation date, rounded to integer milliseconds since the Unix epoch. Use the
point's `timeOffset` in seconds from that date. Provided offsets must be finite and nondecreasing from zero,
including before rounding. On rebuild set the path creation date from `t0 / 1000` seconds since the Unix epoch and
use `dt / 1000` as each point's offset. In the TypeScript API, `pointsToSamples` implements the rebuild mapping. It
always returns offsets. Position and width quantisation happen during encoding.

Map PencilKit's `.pen`, `.monoline`, `.fountainPen`, `.pencil` and `.marker` to `pen`, `monoline`, `fountain`,
`pencil` and `marker` respectively. Use `highlighter` with `multiply` for the bridge's explicit highlight tool.
On rebuild use the corresponding native ink where supported, falling back to pen for unsupported or unknown inks
and to a translucent pen for highlighter. (A PencilKit marker has a chisel nib that follows the Pencil's azimuth,
which the round canonical outline cannot keep.) Preserve unknown ink names and the canonical blend mode with the source
data. Use the canonical outline and multiply compositing when the highlighter needs to match other clients.

Convert the authored light colour to unpremultiplied sRGB plus alpha, scaling and rounding each component to a
byte. Use a palette token only when the tool selected that token. Keep a custom colour as literal RGBA even when
it matches a palette swatch. On rebuild resolve tokens using the light or dark column above for display, while
preserving the token for a later write. Resolve dynamic native colours in the light appearance when capturing.

To build a `PKStrokePoint`, use the reconstructed location, offset and a square size that PencilKit paints at the
reconstructed observed diameter (the inverse of the mapping above). Supply the recovered force, azimuth and altitude. If these channels are absent,
use bridge display defaults such as force 1, azimuth 0 and altitude π/2. Keep the original channel presence when
exporting again. Use full point opacity and carry authored alpha in the ink colour. Build a `PKStrokePath` from
the points and the reconstructed creation date, then a `PKStroke` with the mapped ink and transform. Stored samples
lie on the stroke, but PencilKit's spline passes (P[i−1] − 2 × P[i] + P[i+1]) / 6 away from control point i, which
cuts the corners of a sparse stroke drawn on the web. Where that distance exceeds a quarter of the sample's observed
width, the iPad gives PencilKit the sample three times, so the spline runs straight into it and out of it as other
renderers draw it. It reads a bitmap erase's path ranges back in samples, and skips exact repeats when capturing, so
reopening and saving keeps the stored samples (`Corners` in `InkItems.swift`). Carry a
known seed if the PencilKit initializer supports it, including zero. The surface item owns the transform and the
codec owns the optional group and seed.

The canonical data round-trips the quantised centres, diameters, times and channels. Native particle textures,
nib aspect ratio, per-point opacity, masks, the exact PencilKit spline and wet-ink compositing can be lossy.
Keep canonical bytes and item metadata with an unchanged native projection so reopening and saving does not
resample it or turn native defaults into new stored fields. See Apple's [stroke points](https://developer.apple.com/documentation/pencilkit/pkstrokepoint-swift.struct)
and [ink types](https://developer.apple.com/documentation/pencilkit/pkinkingtool-swift.struct/inktype-swift.enum).

### Existing formats

The PDF reader uses normalized fractions of the unrotated page box, with page W × H and top-left origin. Convert reader `(u, v)` to `x = 1000 × u` and
`y = 1000 × v × H / W`. Reader nominal width fraction becomes `1000 × fraction`. Invert with `u = x / 1000`, `v = y × W / (1000 × H)`, and
`fraction = width / 1000`. For a pressure-sensitive reader pen using its current width rule, observed width is nominal width times `(0.5 + pressure)`. A missing
pressure uses nominal width. Map pressure into the force channel if available for the whole stroke. When converting back to a reader pen, recover pressure from
`w / width − 0.5` where representable: pressure keeps half to one and a half times the nominal width, so choose a nominal width whose range holds the
stroke's observed widths (the iPad keeps the tool's width when it does, else the nearest width that does, else one that keeps the widest points). A reader
highlighter has one width; its readers ignore pressure. Copy times in milliseconds when present. Reader highlighter uses multiply and an authored alpha matching its reader
style. Clip or split against the reader page box when targeting its fractional coordinate range.

A drawing block's world coordinates already have a nominal frame width of 1,000. Positions convert directly. A pen's observed width is its size. A highlighter's
observed width is three times its size and its style uses 0.35 opacity. Match palette tokens to their authored colors. For strokes with missing timing, set dt
to zero or supply known capture timing. The block treats shapes and text as objects with their own geometry. Its fixed width choices cannot round-trip arbitrary
canonical per-point widths.

## Rendering, capture, and editing

Use the observed width as the nib diameter. A one-sample stroke is a disk of diameter w at (x, y). For each pair of successive samples A and B, use the
parameter t from 0 to 1 inclusive. The disk center is ((1 − t) × A.x + t × B.x, (1 − t) × A.y + t × B.y), and its diameter is (1 − t) × A.w + t × B.w.
The stroke is the union of all these disks. This produces round end caps and round exposed joins. If one endpoint disk contains the other, the sweep between
them is the larger disk. A loop can enclose an uncovered area.

Use the stored centers and widths directly. The position and width smoothing functions are the identity, so the center line passes through every sample with
zero displacement and the nib has diameter w there. Ink from nearby samples can cover additional area at a join, taper, or overlap. Keeping the samples in
place preserves the captured shape across renderers.

The reference `strokeToOutline` approximates this union as closed polygon rings with positive net winding over the covered area. It joins the tangents of
successive sweeps where they meet within the adjacent segments and emits overlapping subpaths where needed. It subdivides round arcs so the maximum deviation
of a chord from the arc is at most `tolerance` ink units. This option defaults to 0.0125 and accepts finite values of at least 0.0001. At the default tolerance
the approximation can reduce the covered diameter of a sample disk by at most 0.025 units before coordinate rounding. A renderer can choose a tolerance
according to zoom or export resolution. `outlineToSvgPath` serializes the rings as one `M…L…Z` subpath per ring, with coordinates rounded to four decimal places.

Fill the whole path once with the nonzero winding rule. For a multiply highlighter, composite the stroke once using the authored alpha, with multiply over the
backdrop. A Canvas renderer can fill one path, or render opaque coverage offscreen and apply multiply and opacity on the final composite. In SVG use one filled
path with multiply blending. Painting overlapping rings individually would darken a stroke where it crosses itself. Separate strokes can darken where they
overlap. Group compositing, if supported, uses a shared layer for strokes with the same group ID. `inkForRendering` supplies the pen fallback and
`resolveStrokeColor` resolves the theme token.

`strokeBounds` encloses the swept disks. Each coordinate plus or minus its interpolated radius varies linearly between samples, so the sample disks determine
the bounds. It accepts a decoded stroke or packed bytes. The packed overload validates and computes the box in one pass without allocating point objects.
`strokeHitsCircle` and `strokeIntersectsRect` test the disk sweep, including touches at the boundary, before arc tessellation.

For capture, `simplifyPoints` applies Ramer–Douglas–Peucker in x and y using distance to the finite segment and an ink-unit tolerance. It preserves endpoints,
order and all fields on kept points. If a candidate segment exceeds the tolerance, split at the farthest sample. After twice the ceiling of log₂(point count)
split levels, choose the middle sample of each violating segment instead, bounding the work while keeping the same tolerance. A zero tolerance leaves the
samples intact. Capture should choose a spacing or tolerance that keeps meaningful pressure changes. This spatial criterion can discard a width or pressure
change on a straight run.

`splitStroke(stroke, eraserPath, radius)` takes a list of eraser circle centers in traversal order and one radius in ink units. Each segment of the eraser path
sweeps the circle continuously. A list of one center means a stationary circle. It removes the intervals of the source center line where the local stroke disk
overlaps the eraser sweep, then returns surviving pieces in source order. The disk-based cut avoids leaving ink under the eraser at a newly rounded cap. It can
remove a thin sliver adjacent to the eraser since children still use circular cross sections. Isolated tangent parameters on a multi-point stroke are ignored,
while a contacted dot is removed as a whole.

Retained samples carry their original attributes. At an inserted boundary, interpolate geometry and time along the source segment. Interpolate force and
altitude linearly and azimuth along the shortest wrapped direction, using the decreasing direction for a half-turn tie. Round these channels and time with the
same rules as capture. Each child inherits the parent's group and seed, including zero, starts at dt = 0, and adds its first sample's former dt to the inherited
t0, preserving absolute sample times. The package returns `[stroke]` for a miss and `[]` for complete removal. Encoding quantizes interpolated boundary geometry.

## Golden vectors

Hex is lowercase and represents the entire byte value. Each decoded JSON object can be encoded again to reproduce its vector. The fixtures are also checked in
at [packages/surface/test/fixtures/strokes.json](../packages/surface/test/fixtures/strokes.json).

### pen-dot

`4e4901400001280001000000`

```json
{
  "ink": "pen",
  "color": "default",
  "width": 2,
  "blend": "normal",
  "t0": 0,
  "points": [{ "x": 0, "y": 0, "w": 2, "dt": 0 }]
}
```

### monoline-epoch

`4e49014001001a2b3cfa50fbd095ffbc3103c801ac020004010924079701`

```json
{
  "ink": "monoline",
  "color": "#1a2b3cfa",
  "width": 4,
  "blend": "normal",
  "t0": 1700000000123,
  "points": [
    { "x": 10, "y": 15, "w": 4, "dt": 0 },
    { "x": 10.2, "y": 14.9, "w": 4, "dt": 9 },
    { "x": 12, "y": 14.5, "w": 4, "dt": 160 }
  ]
}
```

### fountain-tilt

`4e49011f02033280018580808010ffffffff0f03a901f001030102fffe03022e08c5200200006300ff0000`

```json
{
  "ink": "fountain",
  "color": "blue",
  "width": 2.5,
  "blend": "normal",
  "t0": 4294967301,
  "group": 128,
  "seed": 4294967295,
  "points": [
    { "x": -8.5, "y": 12, "w": 2.4, "dt": 1, "force": 2, "altitude": 255, "azimuth": 254 },
    { "x": -8.7, "y": 12.1, "w": 3.55, "dt": 9, "force": 197, "altitude": 32, "azimuth": 2 },
    { "x": -8.7, "y": 12.1, "w": 1.05, "dt": 9, "force": 255, "altitude": 0, "azimuth": 0 }
  ]
}
```

### pencil-force

`4e4901010300433a307f087f0203010d00000a050e0780`

```json
{
  "ink": "pencil",
  "color": "#433a307f",
  "width": 0.4,
  "blend": "normal",
  "t0": 127,
  "points": [
    { "x": -0.2, "y": -0.1, "w": 0.05, "dt": 0, "force": 0 },
    { "x": 0.3, "y": -0.4, "w": 0.4, "dt": 7, "force": 128 }
  ]
}
```

### marker-observed-width

`4e49010a0404a001008001029e9c01e0da01a001000a0114000314`

```json
{
  "ink": "marker",
  "color": "green",
  "width": 8,
  "blend": "normal",
  "t0": 128,
  "group": 0,
  "points": [
    { "x": 999.9, "y": 1400, "w": 12, "dt": 0, "altitude": 10 },
    { "x": 999.8, "y": 1401, "w": 12, "dt": 3, "altitude": 20 }
  ]
}
```

### highlighter-multiply

`4e4901600505ac0280a0f1c2b134031428001e02048a010206`

```json
{
  "ink": "highlighter",
  "color": "yellow",
  "width": 15,
  "blend": "multiply",
  "t0": 1800000000000,
  "points": [
    { "x": 1, "y": 2, "w": 15, "dt": 0 },
    { "x": 2.5, "y": 2.1, "w": 15, "dt": 4 },
    { "x": 9.4, "y": 2.2, "w": 15, "dt": 10 }
  ]
}
```

### future-utf8-ink

`4e490154ff07e99baaf09f968b007a2c83cc01ffffffffffffff0f0002ffd9c40980dac40900ff80b48913ffb389130000`

```json
{
  "ink": "雪🖋",
  "color": "#7a2c83cc",
  "width": 0.05,
  "blend": "normal",
  "t0": 9007199254740991,
  "seed": 0,
  "points": [
    { "x": -1000000, "y": 1000000, "w": 0.05, "dt": 0, "azimuth": 255 },
    { "x": 1000000, "y": -1000000, "w": 0.05, "dt": 0, "azimuth": 0 }
  ]
}
```
