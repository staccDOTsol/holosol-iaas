import Foundation

// Standalone executable. This file has no app target membership.
private enum Fixture {
    static let hash = String(repeating: "2", count: 44)
    static let genesis = Evidence.mainnet + String(repeating: "1", count: 12)
    static let now = Date(timeIntervalSince1970: 1_000_000)
    static let headers = ["X-Holosol-Plane": "dev-trial", "X-Holosol-Credits-Charged": "0",
                          "X-Holosol-Trial-Remaining": "0", "X-Holosol-Trial-Limit": "5",
                          "X-Holosol-Fee-Usd": "0.000000000"]
    static let result = #"{"context":{"slot":77},"value":{"blockhash":"\#(hash)","lastValidBlockHeight":81}}"#
    static func block(_ time: Int = 1_000_000, height: Int = 78, hash: String = hash) -> String {
        #"{"blockHeight":\#(height),"blockTime":\#(time),"blockhash":"\#(hash)"}"#
    }
    static func reply(_ result: String = result, id: String = "req", status: Int = 200,
                      headers: [String: String] = headers) -> RPCReply {
        let body = #"{"jsonrpc":"2.0","id":"\#(id)","result":\#(result)}"#
        return RPCReply(status: status, headers: headers, body: Data(body.utf8))
    }
}

private struct Unexpected: Error { let test: String }
private func require(_ condition: Bool, _ test: String) throws {
    guard condition else { throw Unexpected(test: test) }
}

private actor Capture: Transport {
    let failureAt: Int?
    private(set) var ids: [String] = []
    init(_ fail: Int?) { failureAt = fail }

    func send(_ request: URLRequest) async throws -> RPCReply {
        let index = ids.count
        let methods = ["getLatestBlockhash", "getGenesisHash", "getBlock"]
        let paths = ["https://holosol.xyz/rpc", "https://api.mainnet-beta.solana.com/",
                     "https://api.mainnet-beta.solana.com/"]
        guard index < 3, let body = request.httpBody, body.count < 2048,
              let json = try JSONSerialization.jsonObject(with: body) as? [String: Any],
              let id = json["id"] as? String, !id.isEmpty, !ids.contains(id),
              let params = json["params"] as? NSArray else { throw Unexpected(test: "request shape") }
        ids.append(id)
        try require(request.httpMethod == "POST" && request.url?.absoluteString == paths[index], "origin")
        try require(request.timeoutInterval <= 9 && !request.httpShouldHandleCookies, "request controls")
        try require(json["method"] as? String == methods[index] && json["jsonrpc"] as? String == "2.0", "method")
        var allowed: Set<String> = ["content-type", "cache-control"]
        if index == 0 { allowed.insert("x-holosol-trial") }
        try require(Set((request.allHTTPHeaderFields ?? [:]).keys.map { $0.lowercased() }) == allowed, "headers")
        try require(request.value(forHTTPHeaderField: "X-Holosol-Trial") == (index == 0 ? "1" : nil), "trial")
        let options: [String: Any] = ["commitment": "finalized", "transactionDetails": "none",
                                      "rewards": false, "maxSupportedTransactionVersion": 0]
        let expected: [NSArray] = [[["commitment": "finalized"]], [], [77, options]]
        try require(params == expected[index], "params")
        if failureAt == index { throw URLError(.timedOut) }
        let result = [Fixture.result, "\"\(Fixture.genesis)\"", Fixture.block(Int(Date().timeIntervalSince1970))]
        return Fixture.reply(result[index], id: id, headers: index == 0 ? Fixture.headers : [:])
    }
}

@main
struct Offline {
    static func main() async throws {
        let source = Fixture.reply()
        let observation = try Evidence.holosol(source, id: "req")
        try require(observation.slot == 77 && observation.remaining == 0 && observation.limit == 5, "read")
        let genesis = try Evidence.genesis(Fixture.reply("\"\(Fixture.genesis)\""), id: "req")
        try require(genesis == Fixture.genesis, "genesis")
        let cost = ["x-holosol-credits-charged": "1"]
        var rejected = 0
        func reject(_ name: String, _ perform: () throws -> Void) throws {
            do { try perform() }
            catch is CheckFailure { rejected += 1; return }
            throw Unexpected(test: name)
        }
        func rejectRead(_ reply: RPCReply) throws {
            try reject("invalid read") { _ = try Evidence.holosol(reply, id: "req") }
        }
        try reject("verifier charge") {
            _ = try Evidence.genesis(Fixture.reply("\"\(Fixture.genesis)\"", headers: cost), id: "req")
        }
        try reject("block charge") {
            _ = try Evidence.block(Fixture.reply(Fixture.block(), headers: cost), id: "req",
                                   observation: observation, now: Fixture.now)
        }
        for status in [201, 301, 307, 402, 429, 500] { try rejectRead(Fixture.reply(status: status)) }
        try rejectRead(Fixture.reply(id: "wrong"))
        try rejectRead(Fixture.reply("null"))
        try rejectRead(Fixture.reply("[]"))
        for (key, value) in [
            ("X-Holosol-Trial-Remaining", "-1"), ("X-Holosol-Trial-Remaining", "05"),
            ("X-Holosol-Trial-Remaining", "5"), ("X-Holosol-Trial-Limit", "0"),
            ("X-Holosol-Trial-Limit", "1000000000"), ("X-Holosol-Trial-Limit", "1.5"),
            ("X-Holosol-Trial-Limit", "4,5"), ("X-Holosol-Plane", "other"),
            ("X-Holosol-Credits-Charged", "1"), ("X-Holosol-Fee-Usd", "0.001"),
            ("X-Holosol-Fee-Usd", "0."), ("PAYMENT-RESPONSE", ""), ("Payment-Required", ""),
            ("x-holosol-trial-limit", "5")
        ] {
            var headers = Fixture.headers
            headers[key] = value
            try rejectRead(Fixture.reply(headers: headers))
        }
        for name in Fixture.headers.keys where name != "X-Holosol-Fee-Usd" {
            try rejectRead(Fixture.reply(headers: Fixture.headers.filter { $0.key != name }))
        }
        for bad in ["0", "-1", "1.5", "true", "null", "\"77\"", "9007199254740992"] {
            try rejectRead(Fixture.reply(Fixture.result.replacingOccurrences(of: "77", with: bad)))
        }
        let normal = String(decoding: source.body, as: UTF8.self)
        for invalid in [
            normal.replacingOccurrences(of: "2.0", with: "1.0"),
            normal.replacingOccurrences(of: "77", with: #"77,"slot":77"#),
            normal.replacingOccurrences(of: "77", with: #"77,"s\u006cot":77"#),
            normal.replacingOccurrences(of: #""result":"#, with: #""error":null,"result":"#),
            normal.replacingOccurrences(of: "81", with: "0"),
            String(repeating: " ", count: Evidence.maximumBytes) + normal, "{"
        ] {
            try rejectRead(RPCReply(status: 200, headers: Fixture.headers, body: Data(invalid.utf8)))
        }
        for bad in ["", "0", String(repeating: "1", count: 32), String(repeating: "z", count: 44),
                    String(repeating: "2", count: 40), String(repeating: "2", count: 43) + "O"] {
            try rejectRead(Fixture.reply(Fixture.result.replacingOccurrences(of: Fixture.hash, with: bad)))
        }
        try require(Evidence.isHash(String(repeating: "1", count: 31) + "2"), "leading zero bytes")
        for bad in [Fixture.hash, Evidence.mainnet, Fixture.genesis + "1"] {
            try reject("wrong chain") { _ = try Evidence.genesis(Fixture.reply("\"\(bad)\""), id: "req") }
        }
        for bad in [Fixture.block(999_879), Fixture.block(1_000_016), Fixture.block(height: 81),
                    Fixture.block(height: 0), Fixture.block(hash: Fixture.genesis), "null"] {
            try reject("bad block") {
                _ = try Evidence.block(Fixture.reply(bad), id: "req", observation: observation, now: Fixture.now)
            }
        }
        for stamp in [999_880, 1_000_015] {
            let block = try Evidence.block(Fixture.reply(Fixture.block(stamp)), id: "req",
                                           observation: observation, now: Fixture.now)
            try require(!block.fresh(at: block.time.addingTimeInterval(121)), "expiry")
        }
        let transport = Capture(nil)
        let receipt = try await MonitorRPC(transport: transport).check()
        try require(receipt.observation.hash == Fixture.hash && receipt.genesis == Fixture.genesis, "receipt")
        try require(await transport.ids.count == 3, "exactly three requests")
        for step in 0...2 {
            let fail = Capture(step)
            do {
                _ = try await MonitorRPC(transport: fail).check()
                throw Unexpected(test: "missing timeout")
            } catch let e as URLError where e.code == .timedOut {}
            try require(await fail.ids.count == step + 1, "no retry or fallback")
        }
        print("PASS \(rejected) invalid inputs rejected. Verified limits, expiry, request chain and timeout at each hop.")
    }
}
