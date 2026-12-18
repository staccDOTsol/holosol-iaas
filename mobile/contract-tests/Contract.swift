import Foundation

@main
struct ContractTest {
    static func main() throws {
        let rows = try String(contentsOfFile: "ios.tsv", encoding: .utf8).split(separator: "\n")
        precondition(rows.count == 32)
        var failed = 0
        for row in rows {
            let fields = row.split(separator: "\t").map(String.init)
            precondition(fields.count == 9)
            var headers = [String:String]()
            for field in fields[5].split(separator: "|") {
                let pair = field.split(separator: ":", maxSplits: 1)
                headers[String(pair[0])] = String(pair[1])
            }
            func response(_ n: Int) -> RPCReply {
                RPCReply(status: Int(fields[2+n])!, headers: n == 0 ? headers : ["content-type":"application/json"],
                         body: Data(fields[6+n].utf8))
            }
            var accepted = false
            do {
                let o = try Evidence.holosol(response(0), id: "1")
                _ = try Evidence.genesis(response(1), id: "2")
                _ = try Evidence.block(response(2), id: "3", observation: o, now: Date(timeIntervalSince1970: 2000000000))
                accepted = true
            } catch {}
            let pass = accepted == (fields[1] == "1")
            if !pass { failed += 1 }
            print(pass ? "PASS" : "FAIL", fields[0], accepted ? "accepted" : "rejected")
        }
        print("Swift", rows.count - failed, "passed,", failed, "failed")
        if failed > 0 { exit(1) }
    }
}
