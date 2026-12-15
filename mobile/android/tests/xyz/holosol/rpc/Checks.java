package xyz.holosol.rpc;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static xyz.holosol.rpc.Monitor.Reply;

/** Synthetic offline fixtures. Never part of the Android compilation or DEX inputs. */
public final class Checks {
    private static final String BLOCK = "4" + "2".repeat(43);
    private static final String GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" + "3".repeat(12);
    private static final String LATEST = "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"context\":{\"slot\":456},"
            + "\"value\":{\"blockhash\":\"" + BLOCK + "\",\"lastValidBlockHeight\":765}}}";
    private static final String CHAIN = "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":\"" + GENESIS + "\"}";
    private static final String FINAL = "{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"blockhash\":\""
            + BLOCK + "\",\"blockHeight\":741,\"blockTime\":100000}}";
    private static int checks;

    private interface Action { void run() throws Exception; }

    private static void ok(boolean valid) {
        if (!valid) throw new AssertionError("assertion " + (checks + 1));
        checks++;
    }

    private static void reject(Action action) {
        try { action.run(); }
        catch (IllegalArgumentException | IOException expected) { checks++; return; }
        catch (Exception unexpected) { throw new AssertionError(unexpected); }
        throw new AssertionError("accepted invalid input at check " + (checks + 1));
    }

    private static Map<String,List<String>> headers() {
        Map<String,List<String>> h = new LinkedHashMap<>();
        h.put("X-Holosol-Trial-Limit", List.of("5"));
        h.put("X-Holosol-Trial-Remaining", List.of("4"));
        h.put("X-Holosol-Credits-Charged", List.of("0"));
        h.put("X-Holosol-Plane", List.of("dev-trial"));
        return h;
    }

    private static Reply latest() { return new Reply(200, headers(), LATEST); }
    private static Reply chain() { return new Reply(200, Map.of(), CHAIN); }
    private static Reply block() { return new Reply(200, Map.of(), FINAL); }
    private static Monitor.Receipt accept(Reply first) {
        return Monitor.verify(first, chain(), block(), 100004, 148);
    }

    private static void protocol() {
        Monitor.Receipt receipt = accept(latest());
        ok(receipt.slot == 456 && receipt.height == 741 && receipt.validHeight == 765);
        ok(receipt.hash.equals(BLOCK) && receipt.blockTime == 100000 && receipt.elapsedMs == 148);
        ok(receipt.limit == 5 && receipt.remaining == 4 && receipt.checkedAt == 100004);
        for (int status : new int[]{201, 204, 301, 302, 307, 401, 402, 429, 500, 503}) {
            reject(() -> accept(new Reply(status, headers(), LATEST)));
        }
        for (String name : headers().keySet()) {
            var h = headers();
            h.remove(name);
            reject(() -> accept(new Reply(200, h, LATEST)));
            var duplicate = headers();
            duplicate.put(name.toLowerCase(java.util.Locale.ROOT), duplicate.get(name));
            reject(() -> accept(new Reply(200, duplicate, LATEST)));
        }
        for (String pair : List.of("Payment-Required=x", "Payment-Response=",
                "X-Holosol-Credits-Charged=1", "X-Holosol-Fee-Usd=0.0001", "X-Holosol-Fee-Usd=-0",
                "X-Holosol-Plane=devnet", "X-Holosol-Trial-Limit=0", "X-Holosol-Trial-Remaining=5",
                "X-Holosol-Trial-Remaining=7", "X-Holosol-Trial-Remaining=-1", "X-Holosol-Trial-Limit=5.0",
                "X-Holosol-Trial-Limit=+7", "X-Holosol-Trial-Limit= 5", "X-Holosol-Trial-Limit=5,5")) {
            String[] parts = pair.split("=", 2);
            var h = headers();
            h.put(parts[0], List.of(parts[1]));
            reject(() -> accept(new Reply(200, h, LATEST)));
        }
        var free = headers();
        free.put("X-Holosol-Fee-Usd", List.of("0.000000"));
        free.put("X-Holosol-Trial-Remaining", List.of("0"));
        ok(accept(new Reply(200, free, LATEST)).remaining == 0);
        free.put("X-Holosol-Trial-Limit", List.of("5", "5"));
        reject(() -> accept(new Reply(200, free, LATEST)));
        for (String bad : List.of("null", "[]", LATEST + "{}", LATEST.replace("2.0", "1.0"),
                LATEST.replace("\"id\":1", "\"id\":1,\"id\":1"),
                LATEST.replace("\"id\":1", "\"id\":1,\"\\u0069d\":1"),
                LATEST.replace("\"id\":1", "\"id\":\"1\""),
                LATEST.replace("\"id\":1", "\"id\":1,\"error\":null"),
                LATEST.replace("456", "0"), LATEST.replace("456", "-1"), LATEST.replace("456", "true"),
                LATEST.replace("456", "\"456\""), LATEST.replace("456", "456.0"), LATEST.replace("456", "456e0"),
                LATEST.replace("456", "9007199254740992"), LATEST.replace("765", "0"),
                LATEST.replace(BLOCK, "0".repeat(44)), LATEST.replace(BLOCK, "1".repeat(32)),
                "[".repeat(30), " ".repeat(65537))) {
            reject(() -> accept(new Reply(200, headers(), bad)));
        }
        for (String badHash : List.of("1".repeat(32), "4".repeat(43), "z".repeat(44), "l".repeat(44))) {
            reject(() -> Monitor.verify(new Reply(200, headers(), LATEST.replace(BLOCK, badHash)), chain(),
                    new Reply(200, Map.of(), FINAL.replace(BLOCK, badHash)), 100002, 15));
        }
        for (String bad : List.of(CHAIN.replace(GENESIS, BLOCK), CHAIN.replace(GENESIS, GENESIS.substring(0, 32)),
                CHAIN.replace(GENESIS, GENESIS.substring(0, 43) + "0"), CHAIN.replace(":2,", ":3,"))) {
            reject(() -> Monitor.verify(latest(), new Reply(200, Map.of(), bad), block(), 100001, 190));
        }
        for (String bad : List.of(FINAL.replace(BLOCK, GENESIS), FINAL.replace(":3,", ":2,"),
                FINAL.replace("741", "765"), FINAL.replace("741", "0"), FINAL.replace("741", "800"),
                FINAL.replace("100000", "null"), FINAL.replace("100000", "100000.0"))) {
            reject(() -> Monitor.verify(latest(), chain(), new Reply(200, Map.of(), bad), 100001, 140));
        }
        for (long n : new long[]{99985, 100120}) ok(Monitor.verify(latest(), chain(), block(), n, 100).slot == 456);
        for (long n : new long[]{99984, 100121}) reject(() -> Monitor.verify(latest(), chain(), block(), n, 100));
        reject(() -> Monitor.verify(latest(), chain(), block(), 100001, Monitor.TIMEOUT_MS));
        reject(() -> Monitor.verify(latest(), chain(), block(), 100001, -1));
        for (String h : List.of("payment-required", "PAYMENT-RESPONSE", "X-Holosol-Credits-Charged",
                "X-Holosol-Fee-Usd")) {
            Map<String,List<String>> conflict = Map.of(h, List.of("1"));
            reject(() -> Monitor.verify(latest(), new Reply(200, conflict, CHAIN), block(), 100001, 123));
            reject(() -> Monitor.verify(latest(), chain(), new Reply(200, conflict, FINAL), 100001, 123));
        }
    }

    private static class Clock implements Monitor.Clock {
        long tick;
        public long monotonicMs() { return tick; }
        public long wallSeconds() { return 100001; }
    }

    private static void requests() throws Exception {
        Clock time = new Clock();
        List<String> packets = new ArrayList<>();
        Monitor.Receipt result = Monitor.check((endpoint, json) -> {
            int call = packets.size();
            ok(endpoint.equals(call == 0 ? "https://holosol.xyz/rpc" : "https://api.mainnet-beta.solana.com"));
            String packet = new String(OneShot.post(call == 0, json), StandardCharsets.UTF_8);
            ok(packet.contains("X-Holosol-Trial: 1\r\n") == (call == 0));
            ok(!packet.contains("Authorization") && !packet.contains("Cookie") && !packet.contains("Payment"));
            packets.add(packet);
            time.tick += 23;
            return new Reply[]{latest(),chain(),block()}[call];
        }, time);
        ok(result.elapsedMs == 69 && packets.size() == 3);
        ok(packets.get(0).startsWith("POST /rpc HTTP/1.1\r\nHost: holosol.xyz\r\n"));
        ok(packets.get(0).endsWith("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getLatestBlockhash\",\"params\":[{\"commitment\":\"finalized\"}]}"));
        ok(packets.get(1).endsWith("{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"getGenesisHash\",\"params\":[]}"));
        ok(packets.get(2).endsWith("{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"getBlock\",\"params\":[456,{\"commitment\":\"finalized\",\"transactionDetails\":\"none\",\"rewards\":false,\"maxSupportedTransactionVersion\":0}]}"));
        for (int stop : new int[]{1,2,3}) {
            int[] sent = {0};
            reject(() -> Monitor.check((endpoint,json) -> {
                if (++sent[0] == stop) throw new IOException();
                return sent[0] == 1 ? latest() : chain();
            }, new Clock()));
            ok(sent[0] == stop);
        }
        int[] sent = {0};
        reject(() -> Monitor.check((endpoint,json) -> {
            ++sent[0];
            time.tick += Monitor.TIMEOUT_MS;
            return latest();
        }, time));
        ok(sent[0] == 1);
    }

    private static Reply http(String raw) throws IOException {
        return OneShot.read(new ByteArrayInputStream(raw.getBytes(StandardCharsets.UTF_8)));
    }

    private static void framing() throws IOException {
        String start = "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\n";
        String chunk = "Transfer-Encoding: chunked\r\n";
        ok(http(start + "Content-Length: 2\r\n\r\n{}").body.equals("{}"));
        ok(http(start + chunk + "\r\n2\r\n{}\r\n0\r\n\r\n").body.equals("{}"));
        ok(http(start + "\r\n{}").body.equals("{}"));
        for (String bad : List.of("Content-Length: 65537\r\n\r\n", "Content-Length: 8\r\n\r\n{}",
                "Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}", "Content-Encoding: gzip\r\n\r\n{}",
                chunk + "Content-Length: 2\r\n\r\n{}", chunk + "\r\n3\r\n{}", chunk + "\r\n10001\r\n",
                chunk + "\r\n0\r\nPayment-Required: x\r\n\r\n", "X-Test: " + "x".repeat(8193) + "\r\n\r\n",
                "\r\n" + "x".repeat(65537))) reject(() -> http(start + bad));
        reject(() -> http(start.replace("application/json", "text/html") + "\r\n{}"));
        for (int status : new int[]{301, 307, 402, 429, 503}) {
            var stream = new ByteArrayInputStream(("HTTP/1.1 " + status + " Error\r\nignored").getBytes(StandardCharsets.UTF_8));
            reject(() -> OneShot.read(stream));
            ok(stream.available() == 7);
        }
    }

    public static void main(String[] args) throws Exception {
        protocol();
        requests();
        framing();
        System.out.println(checks + " offline assertions passed");
    }
}
