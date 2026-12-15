import Foundation

struct RPCReply: Sendable {
    let status: Int
    let headers: [String: String]
    let body: Data
}

struct Observation: Sendable {
    let slot: Int64
    let hash: String
    let lastValidHeight: Int64
    let remaining: Int
    let limit: Int
}

struct FinalizedBlock: Sendable {
    let height: Int64
    let time: Date

    func fresh(at now: Date) -> Bool {
        (-15...120).contains(now.timeIntervalSince(time))
    }
}

enum CheckFailure: Error, Equatable {
    case unavailable, limited, noFreeRead, inconsistent, stale, timeout, offline
}

enum Evidence {
    static let maximumBytes = 32 * 1024
    static let mainnet = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
    private static let alphabet = Array("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".utf8)

    // Count the decoded bytes, including the zero bytes represented by leading ones.
    static func isHash(_ value: String) -> Bool {
        guard (32...44).contains(value.utf8.count) else { return false }
        let zeros = value.utf8.prefix(while: { $0 == 49 }).count
        var bytes: [Int] = []
        for symbol in value.utf8.dropFirst(zeros) {
            guard var carry = alphabet.firstIndex(of: symbol) else { return false }
            for i in bytes.indices {
                carry += bytes[i] * 58
                bytes[i] = carry % 256
                carry /= 256
            }
            if carry > 0 { bytes.append(carry) }
            if bytes.count + zeros > 32 { return false }
        }
        return !bytes.isEmpty && bytes.count + zeros == 32
    }

    private typealias Object = [String: Any]

    private static func integer(_ field: Any?) throws -> Int64 {
        guard let number = field as? NSNumber,
              ["i", "q", "s", "l"].contains(String(cString: number.objCType)),
              (1...9_007_199_254_740_991).contains(number.int64Value) else { throw CheckFailure.inconsistent }
        return number.int64Value
    }

    private static func count(_ field: String?) throws -> Int {
        guard let field, (1...9).contains(field.utf8.count),
              field == "0" || field.first != "0",
              field.utf8.allSatisfy({ (48...57).contains($0) }),
              let value = Int(field) else { throw CheckFailure.inconsistent }
        return value
    }

    // Foundation collapses duplicate object members. Reject them first, including
    // escaped spellings of the same name. JSONSerialization still validates the
    // full document, and the body is size-limited before either pass.
    private static func uniqueKeys(_ data: Data) -> Bool {
        let bytes = Array(data)
        guard !bytes.contains(0), String(data: data, encoding: .utf8) != nil else { return false }
        var objects: [Set<String>] = []
        var i = 0
        while i < bytes.count {
            switch bytes[i] {
            case 123: // {
                guard objects.count < 32 else { return false }
                objects.append([])
            case 125: // }
                guard objects.popLast() != nil else { return false }
            case 34: // quoted string
                let start = i
                i += 1
                while i < bytes.count && bytes[i] != 34 {
                    i += bytes[i] == 92 ? 2 : 1
                }
                guard i < bytes.count else { return false }
                var next = i + 1
                while next < bytes.count && [9, 10, 13, 32].contains(bytes[next]) { next += 1 }
                if next < bytes.count && bytes[next] == 58 {
                    let raw = Data(bytes[start...i])
                    guard !objects.isEmpty,
                          let key = try? JSONDecoder().decode(String.self, from: raw),
                          objects[objects.count - 1].insert(key).inserted else { return false }
                }
            default: break
            }
            i += 1
        }
        return objects.isEmpty
    }

    private static func validated(_ reply: RPCReply, id: String) throws -> (Any, [String: String]) {
        if reply.status == 402 { throw CheckFailure.noFreeRead }
        if reply.status == 429 { throw CheckFailure.limited }
        guard reply.status == 200, reply.body.count <= maximumBytes else { throw CheckFailure.unavailable }
        var headers: [String: String] = [:]
        for (key, value) in reply.headers {
            guard headers.updateValue(value, forKey: key.lowercased()) == nil else { throw CheckFailure.inconsistent }
        }
        if let fee = headers["x-holosol-fee-usd"], fee != "0" {
            guard fee.hasPrefix("0."), fee.count > 2, fee.dropFirst(2).allSatisfy({ $0 == "0" }) else {
                throw CheckFailure.inconsistent
            }
        }
        guard headers["payment-response"] == nil, headers["payment-required"] == nil,
              (headers["x-holosol-credits-charged"] ?? "0") == "0",
              uniqueKeys(reply.body),
              let envelope = (try? JSONSerialization.jsonObject(with: reply.body)) as? Object,
              envelope["jsonrpc"] as? String == "2.0",
              !id.isEmpty, envelope["id"] as? String == id,
              envelope["error"] == nil, let result = envelope["result"] else {
            throw CheckFailure.inconsistent
        }
        return (result, headers)
    }

    static func holosol(_ reply: RPCReply, id: String) throws -> Observation {
        let (result, h) = try validated(reply, id: id)
        let remaining = try count(h["x-holosol-trial-remaining"])
        let limit = try count(h["x-holosol-trial-limit"])
        guard h["x-holosol-plane"] == "dev-trial", h["x-holosol-credits-charged"] == "0",
              remaining < limit, let root = result as? Object,
              let context = root["context"] as? Object, let value = root["value"] as? Object,
              let hash = value["blockhash"] as? String, isHash(hash) else { throw CheckFailure.inconsistent }
        return Observation(slot: try integer(context["slot"]), hash: hash,
                           lastValidHeight: try integer(value["lastValidBlockHeight"]),
                           remaining: remaining, limit: limit)
    }

    static func genesis(_ reply: RPCReply, id: String) throws -> String {
        let (result, _) = try validated(reply, id: id)
        guard let hash = result as? String, hash.hasPrefix(mainnet), isHash(hash) else {
            throw CheckFailure.inconsistent
        }
        return hash
    }

    static func block(_ reply: RPCReply, id: String, observation: Observation, now: Date) throws -> FinalizedBlock {
        let (result, _) = try validated(reply, id: id)
        guard let block = result as? Object, block["blockhash"] as? String == observation.hash else {
            throw CheckFailure.inconsistent
        }
        let height = try integer(block["blockHeight"])
        guard height < observation.lastValidHeight else { throw CheckFailure.inconsistent }
        let time = try integer(block["blockTime"])
        let checked = FinalizedBlock(height: height, time: Date(timeIntervalSince1970: Double(time)))
        guard checked.fresh(at: now) else { throw CheckFailure.stale }
        return checked
    }
}
