import Foundation

// An in-memory transport for the real MonitorRPC.check(). The trial header
// values came from the reviewed Worker response builder on a fictional call.
actor Circuit: Transport {
    private let row: [String]
    private var calls = 0
    private var ids: Set<String> = []
    init(_ row: [String]) { self.row = row }
    func count() -> Int { calls }
    func send(_ request: URLRequest) async throws -> RPCReply {
        let i = calls
        calls += 1
        precondition(i < 3 && request.httpMethod == "POST")
        precondition(request.url?.absoluteString == (i == 0 ? "https://holosol.xyz/rpc" : "https://api.mainnet-beta.solana.com/"))
        precondition(request.value(forHTTPHeaderField:"X-Holosol-Trial") == (i == 0 ? "1" : nil))
        precondition(!request.httpShouldHandleCookies)
        for name in ["Authorization","Cookie","X-Payment","Payment-Signature","X-Holosol-Session"] {
            precondition(request.value(forHTTPHeaderField:name) == nil)
        }
        let obj = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String:Any]
        let params = obj["params"] as! [Any]
        precondition(obj["jsonrpc"] as? String == "2.0")
        precondition(obj["method"] as? String == ["getLatestBlockhash","getGenesisHash","getBlock"][i])
        if i == 1 { precondition(params.isEmpty) }
        else {
            let options = params.last as! [String:Any]
            precondition(options["commitment"] as? String == "finalized")
            if i == 2 {
                precondition(params.first as? Int == 123456)
                precondition(options["transactionDetails"] as? String == "none")
                precondition(options["rewards"] as? Bool == false)
            }
        }
        let id = obj["id"] as! String
        precondition(ids.insert(id).inserted)
        var h = ["content-type":"application/json"]
        if i == 0 {
            for entry in row[5].split(separator:"|") {
                let pair = entry.split(separator:":",maxSplits:1)
                h[String(pair[0])] = String(pair[1])
            }
        }
        let time = String(Int(Date().timeIntervalSince1970) - 8)
        let body = row[6+i].replacingOccurrences(of:"\"id\":\"\(i+1)\"",with:"\"id\":\"\(id)\"")
            .replacingOccurrences(of:"1999999990",with:time)
        return RPCReply(status: Int(row[2+i])!, headers: h, body: Data(body.utf8))
    }
}

@main struct Journey {
    static func main() async throws {
        let rows = try String(contentsOfFile:"ios.tsv",encoding:.utf8).split(separator:"\n").map {
            $0.split(separator:"\t").map(String.init)
        }
        let cases = ["same-finalized-block":3, "payment-required":1, "ambiguous-payment-required":1,
                     "wrong-genesis":2,"wrong-hash":3,"verifier-offline":3]
        for name in cases.keys.sorted() {
            let tx = Circuit(rows.first(where: { $0[0] == name })!)
            let receipt = try? await MonitorRPC(transport:tx).check()
            let count = await tx.count()
            precondition(count == cases[name])
            if name == "same-finalized-block" {
                precondition(receipt?.observation.slot == 123456 && receipt?.observation.remaining == 4)
            } else { precondition(receipt == nil) }
            print("PASS Swift",name,count,"in-memory requests")
        }
    }
}
