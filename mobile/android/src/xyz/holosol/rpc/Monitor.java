package xyz.holosol.rpc;

import java.io.IOException;
import java.math.BigInteger;
import java.util.List;
import java.util.Map;

/** One foreground check. Each response must validate before the next request is permitted. */
final class Monitor {
    static final String HOLOSOL = "https://holosol.xyz/rpc";
    static final String PUBLIC = "https://api.mainnet-beta.solana.com";
    static final long TIMEOUT_MS = 15000;
    private static final String MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
    private static final String B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

    interface Transport {
        Reply send(String endpoint, String json) throws IOException;
    }

    interface Clock {
        long wallSeconds();
        long monotonicMs();
    }

    static final class Reply {
        final int status;
        final Map<String,List<String>> headers;
        final String body;
        Reply(int status, Map<String,List<String>> headers, String body) {
            this.status = status;
            this.headers = headers;
            this.body = body;
        }
        String header(String name) {
            String value = null;
            for (Map.Entry<String,List<String>> pair : headers.entrySet()) {
                if (name.equalsIgnoreCase(pair.getKey())) {
                    require(value == null && pair.getValue().size() == 1);
                    value = pair.getValue().get(0);
                    require(value != null);
                }
            }
            return value;
        }
    }

    static final class Receipt {
        final long slot, height, validHeight, blockTime, checkedAt, elapsedMs, remaining, limit;
        final String hash;
        private Receipt(Head head, long height, long blockTime, long now, long elapsedMs) {
            this.slot = head.slot;
            this.height = height;
            this.validHeight = head.validHeight;
            this.hash = head.hash;
            this.blockTime = blockTime;
            this.checkedAt = now;
            this.elapsedMs = elapsedMs;
            this.remaining = head.remaining;
            this.limit = head.limit;
        }
    }

    static Receipt check(Transport transport, Clock clock) throws IOException {
        long start = clock.monotonicMs();
        Head head = new Head(transport.send(HOLOSOL, request(1, "getLatestBlockhash",
                "[{\"commitment\":\"finalized\"}]")));
        elapsed(clock, start);
        genesis(transport.send(PUBLIC, request(2, "getGenesisHash", "[]")));
        elapsed(clock, start);
        Reply block = transport.send(PUBLIC, request(3, "getBlock", "[" + head.slot +
                ",{\"commitment\":\"finalized\",\"transactionDetails\":\"none\"," +
                "\"rewards\":false,\"maxSupportedTransactionVersion\":0}]"));
        return complete(head, block, clock.wallSeconds(), elapsed(clock, start));
    }

    private static long elapsed(Clock clock, long start) {
        long duration = clock.monotonicMs() - start;
        require(duration >= 0 && duration < TIMEOUT_MS);
        return duration;
    }

    private static String request(int id, String method, String params) {
        return "{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"method\":\"" + method +
                "\",\"params\":" + params + "}";
    }

    static Receipt verify(Reply latest, Reply genesis, Reply block, long nowSeconds, long elapsedMs) {
        Head head = new Head(latest);
        genesis(genesis);
        return complete(head, block, nowSeconds, elapsedMs);
    }

    private static Object result(Reply reply, int id) {
        require(reply.status == 200 && reply.header("payment-response") == null
                && reply.header("payment-required") == null);
        String charged = reply.header("x-holosol-credits-charged");
        require(charged == null || charged.equals("0"));
        String fee = reply.header("x-holosol-fee-usd");
        require(fee == null || fee.matches("0(\\.0+)?"));
        Map<?,?> obj = Json.object(reply.body);
        require("2.0".equals(obj.get("jsonrpc")) && Long.valueOf(id).equals(obj.get("id"))
                && !obj.containsKey("error") && obj.containsKey("result"));
        return obj.get("result");
    }

    private static final class Head {
        final long slot, validHeight, remaining, limit;
        final String hash;
        Head(Reply latest) {
            Map<?,?> data = map(result(latest, 1));
            require("dev-trial".equals(latest.header("x-holosol-plane"))
                    && "0".equals(latest.header("x-holosol-credits-charged")));
            remaining = count(latest.header("x-holosol-trial-remaining"));
            limit = count(latest.header("x-holosol-trial-limit"));
            require(remaining < limit);
            slot = positive(map(data.get("context")).get("slot"));
            Map<?,?> block = map(data.get("value"));
            validHeight = positive(block.get("lastValidBlockHeight"));
            hash = hash32(block.get("blockhash"));
        }
    }

    private static void genesis(Reply reply) {
        require(hash32(result(reply, 2)).startsWith(MAINNET));
    }

    private static Receipt complete(Head head, Reply block, long now, long duration) {
        Map<?,?> data = map(result(block, 3));
        long height = positive(data.get("blockHeight"));
        long time = positive(data.get("blockTime"));
        require(duration >= 0 && duration < TIMEOUT_MS && now > 0
                && head.hash.equals(data.get("blockhash")) && height < head.validHeight
                && now - time >= -15 && now - time <= 120);
        return new Receipt(head, height, time, now, duration);
    }

    private static Map<?,?> map(Object obj) {
        require(obj instanceof Map);
        return (Map<?,?>)obj;
    }

    private static long positive(Object obj) {
        require(obj instanceof Long && (Long)obj > 0 && (Long)obj <= 9007199254740991L);
        return (Long)obj;
    }

    private static long count(String header) {
        require(header != null && header.matches("0|[1-9][0-9]{0,8}"));
        return Long.parseLong(header);
    }

    private static String hash32(Object value) {
        require(value instanceof String);
        String hash = (String)value;
        require(hash.length() >= 32 && hash.length() <= 44);
        int zeros = 0;
        while (zeros < hash.length() && hash.charAt(zeros) == '1') zeros++;
        BigInteger number = BigInteger.ZERO;
        for (int i = zeros; i < hash.length(); i++) {
            int digit = B58.indexOf(hash.charAt(i));
            require(digit >= 0);
            number = number.multiply(BigInteger.valueOf(58)).add(BigInteger.valueOf(digit));
        }
        require(zeros + (number.bitLength() + 7) / 8 == 32 && number.signum() > 0);
        return hash;
    }

    private static void require(boolean valid) {
        if (!valid) throw new IllegalArgumentException("Unverified RPC response");
    }
}
