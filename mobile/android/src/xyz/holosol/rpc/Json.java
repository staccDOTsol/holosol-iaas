package xyz.holosol.rpc;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;

/** Strict response reader. Reject ambiguous keys and retain integer types without rounding. */
final class Json {
    private final String text;
    private int pos, items;

    private Json(String text) { this.text = text; }

    static Map<?, ?> object(String text) {
        require(text != null && text.length() <= 65536);
        Json input = new Json(text);
        Object result = input.read(0);
        input.space();
        require(input.pos == text.length() && result instanceof Map);
        return (Map<?, ?>) result;
    }

    private Object read(int depth) {
        require(depth <= 16 && ++items <= 2048);
        space();
        if (take('{')) {
            Map<String, Object> out = new HashMap<>();
            space();
            if (take('}')) return out;
            do {
                space();
                String name = string();
                space();
                require(!out.containsKey(name) && take(':'));
                out.put(name, read(depth + 1));
                space();
            } while (take(','));
            require(take('}'));
            return out;
        }
        if (take('[')) {
            ArrayList<Object> values = new ArrayList<>();
            space();
            if (take(']')) return values;
            do {
                values.add(read(depth + 1));
                space();
            } while (take(','));
            require(take(']'));
            return values;
        }
        if (text.startsWith("\"", pos)) return string();
        if (text.startsWith("true", pos)) { pos += 4; return Boolean.TRUE; }
        if (text.startsWith("false", pos)) { pos += 5; return Boolean.FALSE; }
        if (text.startsWith("null", pos)) { pos += 4; return null; }
        int start = pos;
        take('-');
        if (!take('0')) digits();
        boolean integer = true;
        if (take('.')) { integer = false; digits(); }
        if (take('e') || take('E')) {
            integer = false;
            if (!take('-')) take('+');
            digits();
        }
        if (integer) return Long.valueOf(text.substring(start, pos));
        return Decimal.VALUE;
    }

    private enum Decimal { VALUE }

    private void digits() {
        int start = pos;
        while (pos < text.length() && text.charAt(pos) >= '0' && text.charAt(pos) <= '9') pos++;
        require(pos > start);
    }

    private String string() {
        require(take('"'));
        StringBuilder value = new StringBuilder();
        while (!take('"')) {
            require(pos < text.length());
            char c = text.charAt(pos++);
            require(c >= 32);
            if (c == '\\') {
                require(pos < text.length());
                char escape = text.charAt(pos++);
                if (escape == 'u') {
                    int code = 0;
                    for (int i = 0; i < 4; i++) {
                        require(pos < text.length());
                        char hex = text.charAt(pos++);
                        int digit = Character.digit(hex, 16);
                        require(hex < 128 && digit >= 0);
                        code = code * 16 + digit;
                    }
                    c = (char)code;
                } else {
                    int index = "\"\\/bfnrt".indexOf(escape);
                    require(index >= 0);
                    c = "\"\\/\b\f\n\r\t".charAt(index);
                }
            }
            value.append(c);
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (Character.isHighSurrogate(c)) {
                require(++i < value.length() && Character.isLowSurrogate(value.charAt(i)));
            } else require(!Character.isLowSurrogate(c));
        }
        return value.toString();
    }

    private void space() {
        while (pos < text.length() && " \n\r\t".indexOf(text.charAt(pos)) >= 0) pos++;
    }

    private boolean take(char c) {
        if (pos == text.length() || text.charAt(pos) != c) return false;
        pos++;
        return true;
    }

    private static void require(boolean valid) {
        if (!valid) throw new IllegalArgumentException();
    }
}
