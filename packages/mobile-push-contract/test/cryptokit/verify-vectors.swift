// Re-verifies test/fixtures/ed25519.json with CryptoKit on macOS or iPadOS.
// Run from the package directory: swift test/cryptokit/verify-vectors.swift test/fixtures/ed25519.json
// It rebuilds every canonical encoding from the README rules (not from the TypeScript code), checks each signature,
// the relay nonce, the receipt and the collapse ID with CryptoKit, and applies the byte part of the key and signature
// rules itself. It does not do curve arithmetic: for off-curve and mixed-order vectors it checks that the byte rules
// pass them and takes the rejection from the fixture, which the TypeScript rule and the generator compute.
import CryptoKit
import Foundation

var failures = 0
func check(_ condition: Bool, _ label: String) {
  if !condition { failures += 1; print("FAIL", label) }
}

func b64u(_ s: String) -> Data {
  var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
  while t.count % 4 != 0 { t += "=" }
  return Data(base64Encoded: t)!
}
func b64uString(_ d: Data) -> String {
  d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}
func hex(_ s: String) -> Data {
  precondition(s.count % 2 == 0, "odd hex length")
  var d = Data(); var i = s.startIndex
  while i < s.endIndex { let j = s.index(i, offsetBy: 2); d.append(UInt8(s[i..<j], radix: 16)!); i = j }
  return d
}

// Canonical encoding: each part is a 2-byte big-endian length and the bytes, starting with the domain string.
enum Field { case bytes(String), text(String), uint(Int), absent }
func encode(_ domain: String, _ fields: [Field]) -> Data {
  var out = Data()
  func part(_ d: Data) { out.append(UInt8(d.count >> 8)); out.append(UInt8(d.count & 255)); out.append(d) }
  part(Data("nibloft-push/1/\(domain)".utf8))
  for field in fields {
    switch field {
    case .bytes(let s): part(b64u(s))
    case .text(let s): part(Data(s.utf8))
    case .uint(let n): var be = UInt64(n).bigEndian; part(Data(bytes: &be, count: 8))
    case .absent: part(Data())
    }
  }
  return out
}
func s(_ body: [String: Any], _ key: String) -> String { body[key] as! String }
func n(_ body: [String: Any], _ key: String) -> Int { (body[key] as! NSNumber).intValue }
func fields(_ action: String, _ b: [String: Any]) -> [Field] {
  switch action {
  case "enrollment-start":
    let t = b["target"] as! [String: Any]
    let replaces: Field = (b["replaces"] is NSNull) ? .absent : .bytes(s(b, "replaces"))
    return [.bytes(s(b, "instanceHandle")), .bytes(s(b, "installationId")), .bytes(s(b, "nonce")), .text(s(t, "environment")), .text(s(t, "topic")), .bytes(s(t, "deviceToken")), replaces]
  case "enrollment-proof":
    return [.bytes(s(b, "instanceHandle")), .bytes(s(b, "installationId")), .bytes(s(b, "nonce")), .bytes(s(b, "receipt"))]
  case "registration-commit":
    return [.bytes(s(b, "instanceHandle")), .bytes(s(b, "installationId")), .text(s(b, "instanceId")), .bytes(s(b, "intentId")), .bytes(s(b, "grant"))]
  case "enrollment-redeem":
    return [.bytes(s(b, "instanceHandle")), .bytes(s(b, "installationId")), .bytes(s(b, "grant")), .uint(n(b, "expiresAt"))]
  case "app-revoke", "sender-revoke":
    return [.bytes(s(b, "instanceHandle")), .bytes(s(b, "installationId")), .bytes(s(b, "nonce"))]
  case "send":
    return [.bytes(s(b, "instanceHandle")), .bytes(s(b, "capabilityId")), .bytes(s(b, "idempotencyKey")), .text(s(b, "kind")), .uint(n(b, "expiresAt"))]
  case "feedback":
    return [.bytes(s(b, "instanceHandle")), .bytes(s(b, "capabilityId")), .uint(n(b, "validUntil"))]
  default: fatalError("unknown action \(action)")
  }
}

// Byte part of the point rule: canonical y, no negative zero, not one of the eight small-order points.
let p = hex("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f")
let pMinus1 = hex("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f")
let one = hex("0100000000000000000000000000000000000000000000000000000000000000")
let smallOrder: Set<Data> = Set([
  "0100000000000000000000000000000000000000000000000000000000000000",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
].map(hex))
func lessThan(_ a: Data, _ b: Data) -> Bool {  // little-endian 32-byte compare
  for i in stride(from: 31, through: 0, by: -1) where a[a.startIndex + i] != b[b.startIndex + i] { return a[a.startIndex + i] < b[b.startIndex + i] }
  return false
}
func pointBytesVerdict(_ e: Data) -> String? {
  if e.count != 32 { return "wrong_length" }
  var y = e; y[y.startIndex + 31] &= 0x7f
  if !lessThan(y, p) { return "non_canonical" }
  if e[e.startIndex + 31] & 0x80 != 0 && (y == one || y == pMinus1) { return "non_canonical" }
  if smallOrder.contains(Data(e)) { return "small_order" }
  return nil  // the curve-arithmetic part (on curve, prime-order subgroup) decides the rest
}
let order = hex("edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010")

let json = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))) as! [String: Any]

// Seeds are exactly 32 bytes and derive the listed keys.
let seeds = json["seeds"] as! [String: String]
let publicKeys = json["publicKeys"] as! [String: String]
for (name, seed) in seeds {
  check(seed.count == 64, "seed \(name) has 64 hex digits")
  let key = try Curve25519.Signing.PrivateKey(rawRepresentation: hex(seed))
  check(b64uString(key.publicKey.rawRepresentation) == publicKeys[name], "seed \(name) derives its public key")
}

for (action, value) in (json["vectors"] as! [String: [String: Any]]).sorted(by: { $0.key < $1.key }) {
  let body = value["body"] as! [String: Any]
  let canonical = encode(action, fields(action, body))
  check(canonical == hex(value["canonical"] as! String), "\(action) canonical bytes")
  let key = try Curve25519.Signing.PublicKey(rawRepresentation: b64u(value["publicKey"] as! String))
  let signature = b64u(value["signature"] as! String)
  check(key.isValidSignature(signature, for: canonical), "\(action) signature verifies")
  var altered = canonical; altered[altered.startIndex + altered.count - 1] ^= 1
  check(!key.isValidSignature(signature, for: altered), "\(action) altered bytes fail")
  print("vector", action, "ok")
}

let receipt = json["receipt"] as! [String: Any]
let start = receipt["start"] as! [String: Any]
let target = start["target"] as! [String: Any]
let receiptBytes = encode("enrollment-receipt", [.bytes(s(start, "installationId")), .bytes(s(target, "deviceToken")), .text(s(target, "topic")), .text(s(target, "environment")), .bytes(s(start, "instanceHandle")), .bytes(s(start, "nonce"))])
check(receiptBytes == hex(receipt["canonical"] as! String), "receipt canonical bytes")
let mac = HMAC<SHA256>.authenticationCode(for: receiptBytes, using: SymmetricKey(data: b64u(receipt["secret"] as! String)))
check(b64uString(Data(mac)) == receipt["receipt"] as! String, "receipt HMAC")
print("receipt ok")

let nonceVector = json["nonce"] as! [String: Any]
let windowStart = n(nonceVector, "windowStart")
let nonceMac = HMAC<SHA256>.authenticationCode(for: encode("nonce", [.uint(windowStart)]), using: SymmetricKey(data: hex(nonceVector["relayKey"] as! String)))
var windowBytes = UInt64(windowStart).bigEndian
let expectedNonce = Data(bytes: &windowBytes, count: 8) + Data(nonceMac).prefix(24)
check(b64uString(expectedNonce) == nonceVector["nonce"] as! String, "relay nonce")
check(n(nonceVector, "windowStart") % 30 == 0 && n(nonceVector, "expiresAt") == windowStart + 120, "nonce window")
print("nonce ok")

let collapse = json["collapseId"] as! [String: Any]
let input = collapse["input"] as! [String: Any]
let collapseBytes = encode("collapse-id", [.bytes(s(input, "instanceHandle")), .bytes(s(input, "installationId")), .bytes(s(input, "idempotencyKey"))])
check(collapseBytes == hex(collapse["canonical"] as! String), "collapse canonical bytes")
let collapseMac = HMAC<SHA256>.authenticationCode(for: collapseBytes, using: SymmetricKey(data: hex(collapse["relayKey"] as! String)))
check(b64uString(Data(collapseMac)) == collapse["collapseId"] as! String, "collapse HMAC")
print("collapse id ok")

var rawImports = 0
let points = json["points"] as! [[String: String]]
for point in points {
  let e = hex(point["encoding"]!)
  let verdict = point["verdict"]!
  let bytes = pointBytesVerdict(e)
  switch verdict {
  case "non_canonical", "small_order": check(bytes == verdict, "point \(point["name"]!): byte rule gives \(verdict), got \(bytes ?? "pass")")
  default: check(bytes == nil, "point \(point["name"]!): byte rule passes it to the arithmetic check")
  }
  if verdict != "valid", (try? Curve25519.Signing.PublicKey(rawRepresentation: e)) != nil { rawImports += 1 }
}
print("points ok:", points.count, "| rejected encodings CryptoKit imports as keys without the rule:", rawImports)

// Signature edge cases. Final verdict = contract rule (byte part here, arithmetic part from the fixture) and CryptoKit.
for vector in json["signatures"] as! [[String: String]] {
  let a = b64u(vector["publicKey"]!), sig = b64u(vector["signature"]!), msg = hex(vector["message"]!)
  let reason = vector["reason"]!
  var rule = pointBytesVerdict(a) == nil && pointBytesVerdict(sig.prefix(32)) == nil && lessThan(Data(sig.suffix(32)), order)
  if reason.hasSuffix("mixed_order") || reason.hasSuffix("not_on_curve") {
    check(rule, "\(vector["name"]!): byte rule passes, arithmetic rule rejects")
    rule = false
  }
  let raw = (try? Curve25519.Signing.PublicKey(rawRepresentation: a))?.isValidSignature(sig, for: msg) ?? false
  let final = rule && raw
  check(final == (vector["verdict"] == "valid"), "signature \(vector["name"]!)")
  print("signature", vector["name"]!, "| expected", vector["verdict"]!, "| raw CryptoKit", raw, "| with rule", final)
}

if failures > 0 { print("FAILURES:", failures); exit(1) }
print("all CryptoKit checks passed")
