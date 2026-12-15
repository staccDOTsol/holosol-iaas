import Foundation

protocol Transport: Sendable {
    func send(_ request: URLRequest) async throws -> RPCReply
}

// One ephemeral session per call. Never negotiate authentication or follow a redirect.
final class PublicHTTPS: NSObject, Transport, URLSessionTaskDelegate {
    private let protocols: [AnyClass]?
    init(protocols: [AnyClass]? = nil) { self.protocols = protocols }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        completionHandler(challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust
                          ? .performDefaultHandling : .cancelAuthenticationChallenge, nil)
    }

    func send(_ request: URLRequest) async throws -> RPCReply {
        guard let url = request.url, url == MonitorRPC.holosol || url == MonitorRPC.solana,
              request.httpMethod == "POST", let body = request.httpBody, body.count <= 2048 else {
            throw CheckFailure.unavailable
        }
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCredentialStorage = nil
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.timeoutIntervalForRequest = 7
        config.timeoutIntervalForResource = 9
        config.waitsForConnectivity = false
        if let protocols { config.protocolClasses = protocols }
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (stream, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, http.url == url else { throw CheckFailure.unavailable }
        // Do not consume error bodies, including payment offers.
        if http.statusCode == 402 { throw CheckFailure.noFreeRead }
        if http.statusCode == 429 { throw CheckFailure.limited }
        guard http.statusCode == 200, http.mimeType == "application/json",
              http.expectedContentLength <= Int64(Evidence.maximumBytes) else { throw CheckFailure.unavailable }
        var headers: [String: String] = [:]
        for (key, value) in http.allHeaderFields {
            guard let name = key as? String, let text = value as? String else { throw CheckFailure.inconsistent }
            headers[name] = text
        }
        var data = Data()
        for try await byte in stream {
            guard data.count < Evidence.maximumBytes else { throw CheckFailure.unavailable }
            data.append(byte)
        }
        return RPCReply(status: http.statusCode, headers: headers, body: data)
    }
}

struct Receipt: Identifiable, Sendable {
    let id: String
    let observation: Observation
    let block: FinalizedBlock
    let genesis: String
    let timestamp: Date
    let readTime: Duration
    let totalTime: Duration
}

struct MonitorRPC: Sendable {
    static let holosol = URL(string: "https://holosol.xyz/rpc")!
    // Keep the trailing slash. URLSession reports the response URL with it, and
    // PublicHTTPS accepts a reply only from the exact URL it asked for.
    static let solana = URL(string: "https://api.mainnet-beta.solana.com/")!
    let transport: any Transport

    private func request(_ method: String, params: [Any], id: String) throws -> URLRequest {
        let read = method == "getLatestBlockhash"
        var request = URLRequest(url: read ? Self.holosol : Self.solana)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.timeoutInterval = 7
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        if read { request.setValue("1", forHTTPHeaderField: "X-Holosol-Trial") }
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "jsonrpc": "2.0", "id": id, "method": method, "params": params
        ])
        return request
    }

    func check() async throws -> Receipt {
        let start = ContinuousClock.now
        let id = UUID().uuidString
        let read = try request("getLatestBlockhash", params: [["commitment":"finalized"]], id: id)
        let reply = try await transport.send(read)
        let readTime = start.duration(to: .now)
        let observation = try Evidence.holosol(reply, id: id)
        try Task.checkCancellation()
        let genesisID = UUID().uuidString
        let identity = try request("getGenesisHash", params: [], id: genesisID)
        let genesis = try Evidence.genesis(await transport.send(identity), id: genesisID)
        try Task.checkCancellation()
        let blockID = UUID().uuidString
        let options: [String: Any] = [
            "commitment":"finalized", "transactionDetails":"none", "rewards": false,
            "maxSupportedTransactionVersion": 0
        ]
        let lookup = try request("getBlock", params: [observation.slot, options], id: blockID)
        let blockReply = try await transport.send(lookup)
        try Task.checkCancellation()
        let timestamp = Date()
        let block = try Evidence.block(blockReply, id: blockID, observation: observation, now: timestamp)
        return Receipt(id: id, observation: observation, block: block, genesis: genesis,
                       timestamp: timestamp, readTime: readTime, totalTime: start.duration(to: .now))
    }
}
