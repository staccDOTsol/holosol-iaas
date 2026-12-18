package xyz.holosol.rpc;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SNIHostName;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * A single TLS connection per POST. Restrict the wire format to HTTP/1.1 so a
 * client library cannot replay a trial request after an ambiguous disconnect.
 * Trust and hostname checks use the platform TLS implementation.
 */
final class OneShot implements Monitor.Transport, Closeable {
    /** The server answered, but has no read to give right now. */
    static final class Limited extends IOException {}

    private static final int MAX_BYTES = 65536;
    private volatile boolean closed;
    private volatile Socket active;

    @Override public void close() {
        closed = true;
        Socket socket = active;
        if (socket != null) {
            try { socket.close(); } catch (IOException ignored) {}
        }
    }

    @Override public Monitor.Reply send(String endpoint, String json) throws IOException {
        boolean trial = Monitor.HOLOSOL.equals(endpoint);
        check(trial || Monitor.PUBLIC.equals(endpoint));
        String host = trial ? "holosol.xyz" : "api.mainnet-beta.solana.com";
        try (Socket tcp = new Socket()) {
            active = tcp;
            check(!closed);
            tcp.connect(new InetSocketAddress(host, 443), 4500);
            tcp.setSoTimeout(5000);
            SSLSocketFactory factory = (SSLSocketFactory) SSLSocketFactory.getDefault();
            try (SSLSocket tls = (SSLSocket)factory.createSocket(tcp, host, 443, true)) {
                SSLParameters params = tls.getSSLParameters();
                params.setServerNames(Collections.singletonList(new SNIHostName(host)));
                params.setEndpointIdentificationAlgorithm("HTTPS");
                tls.setSSLParameters(params);
                tls.setSoTimeout(5000);
                tls.startHandshake();
                check(!closed);
                OutputStream out = tls.getOutputStream();
                out.write(post(trial, json));
                out.flush();
                return read(tls.getInputStream());
            }
        } finally {
            active = null;
        }
    }

    static byte[] post(boolean trial, String json) {
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        String target = trial ? "/rpc HTTP/1.1\r\nHost: holosol.xyz" :
                "/ HTTP/1.1\r\nHost: api.mainnet-beta.solana.com";
        String headers = "POST " + target + "\r\nAccept: application/json\r\n" +
                "Content-Type: application/json\r\nAccept-Encoding: identity\r\n" +
                (trial ? "X-Holosol-Trial: 1\r\n" : "") +
                "Connection: close\r\nContent-Length: " + body.length + "\r\n\r\n";
        byte[] prefix = headers.getBytes(StandardCharsets.US_ASCII);
        byte[] packet = new byte[prefix.length + body.length];
        System.arraycopy(prefix, 0, packet, 0, prefix.length);
        System.arraycopy(body, 0, packet, prefix.length, body.length);
        return packet;
    }

    static Monitor.Reply read(InputStream stream) throws IOException {
        // Never inspect a payment challenge, redirect or error response body.
        String status = line(stream, 512);
        if (status.matches("HTTP/1\\.[01] (402|429)( .*)?")) throw new Limited();
        check(status.matches("HTTP/1\\.[01] 200( .*)?"));
        InputStream in = new BufferedInputStream(stream);
        Map<String,List<String>> headers = new LinkedHashMap<>();
        int budget = 32768;
        for (int i = 0; ; i++) {
            check(i < 128);
            String field = line(in, Math.min(budget, 8192));
            budget -= field.length() + 2;
            if (field.isEmpty()) break;
            int colon = field.indexOf(':');
            check(colon > 0);
            String name = field.substring(0, colon).toLowerCase(Locale.ROOT);
            check(name.matches("[a-z0-9!#$%&'*+.^_|~-]+"));
            headers.computeIfAbsent(name, k -> new ArrayList<>()).add(field.substring(colon + 1).trim());
        }
        Monitor.Reply head = new Monitor.Reply(200, headers, null);
        String type = head.header("content-type"), encoding = head.header("content-encoding");
        check(type != null && "application/json".equalsIgnoreCase(type.split(";", 2)[0].trim()));
        check(encoding == null || "identity".equalsIgnoreCase(encoding));
        String transfer = head.header("transfer-encoding"), length = head.header("content-length");
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        if (transfer != null) {
            check(length == null && "chunked".equalsIgnoreCase(transfer));
            for (int i = 0; ; i++) {
                check(i < 1024);
                String size = line(in, 8);
                check(size.matches("[a-fA-F0-9]{1,7}"));
                int count = Integer.parseInt(size, 16);
                copy(in, bytes, count);
                check(line(in, 1).isEmpty()); // No unsolicited trailers.
                if (count == 0) break;
            }
        } else if (length != null) {
            check(length.matches("[0-9]{1,6}"));
            copy(in, bytes, Integer.parseInt(length));
        } else {
            for (int c; (c = in.read()) != -1; ) {
                check(bytes.size() < MAX_BYTES);
                bytes.write(c);
            }
        }
        String body = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes.toByteArray())).toString();
        return new Monitor.Reply(200, headers, body);
    }

    private static String line(InputStream in, int max) throws IOException {
        StringBuilder value = new StringBuilder();
        while (value.length() <= max) {
            int c = in.read();
            if (c == '\r') {
                check(in.read() == '\n');
                return value.toString();
            }
            check(c == '\t' || (c >= 32 && c <= 126));
            value.append((char)c);
        }
        throw new IOException();
    }

    private static void copy(InputStream in, ByteArrayOutputStream bytes, int count) throws IOException {
        check(count <= MAX_BYTES - bytes.size());
        byte[] buffer = new byte[Math.min(count, 8192)];
        while (count > 0) {
            int n = in.read(buffer, 0, Math.min(count, buffer.length));
            check(n > 0);
            bytes.write(buffer, 0, n);
            count -= n;
        }
    }

    private static void check(boolean ok) throws IOException {
        if (!ok) throw new IOException();
    }
}
