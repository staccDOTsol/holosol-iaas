import Foundation

// The in-memory journeys skip PublicHTTPS. This runs its real send() through
// URLSession with a local URLProtocol, so the reply-URL check is exercised for
// both endpoints. No request leaves the process.
final class Local: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var status = 200
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let body = Data("{}".utf8)
        // A root URL always comes back with a path, as it does from a server.
        var parts = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!
        if parts.path.isEmpty { parts.path = "/" }
        let reply = HTTPURLResponse(url: parts.url!, statusCode: Self.status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json", "Content-Length": String(body.count)])!
        client?.urlProtocol(self, didReceive: reply, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@main struct Loopback {
    static func main() async throws {
        let transport = PublicHTTPS(protocols: [Local.self])
        for url in [MonitorRPC.holosol, MonitorRPC.solana] {
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.httpBody = Data("{}".utf8)
            Local.status = 200
            let reply = try await transport.send(request)
            precondition(reply.status == 200 && reply.body == Data("{}".utf8))
            for (status, expected) in [(402, CheckFailure.noFreeRead), (429, .limited), (503, .unavailable)] {
                Local.status = status
                do { _ = try await transport.send(request); preconditionFailure("accepted \(status)") }
                catch { precondition(error as? CheckFailure == expected, "\(status) gave \(error)") }
            }
            print("PASS Swift transport \(url.absoluteString)")
        }
    }
}
