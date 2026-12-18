package xyz.holosol.rpc;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.IOException;
import java.text.NumberFormat;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int INK = 0xff091519, PANEL = 0xff102328, LINE = 0xff274148;
    private static final int WHITE = 0xfff0f9f6, MUTED = 0xffa6bfc3, MINT = 0xff73f0cb;
    private static final int WARN = 0xffffbf88;
    private static final int FILL = -1, WRAP = -2;
    private static final int MAX_RECEIPTS = 5;
    private static final String UNVERIFIED = "No verified result. A free read may have been used.";
    private static final String LIMITED = "No free read is available right now. Try again later.";
    private static final Monitor.Clock TIME = new Monitor.Clock() {
        public long wallSeconds() { return System.currentTimeMillis() / 1000; }
        public long monotonicMs() { return SystemClock.elapsedRealtime(); }
    };

    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ArrayList<Monitor.Receipt> receipts = new ArrayList<>();
    private OneShot current;
    private TextView status, hero, detail, count, timing, quota;
    private LinearLayout history, metrics;
    private Button check;
    private final Runnable timeout = () -> {
        if (current != null) {
            current.close();
            current = null;
            unavailable(UNVERIFIED);
        }
    };
    private final Runnable expire = this::idle;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        Object previous = getLastNonConfigurationInstance();
        if (previous instanceof Monitor.Receipt[]) {
            for (Monitor.Receipt r : (Monitor.Receipt[])previous) receipts.add(r);
        }
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(INK);
        scroll.setFillViewport(true);
        scroll.setVerticalScrollBarEnabled(false);
        scroll.setSaveEnabled(false);
        if (Build.VERSION.SDK_INT >= 35) {
            scroll.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets edge = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                v.setPadding(edge.left, edge.top, edge.right, edge.bottom);
                return insets;
            });
        }
        LinearLayout page = column();
        int side = Math.max(18, (getResources().getConfiguration().screenWidthDp - 540) / 2);
        pad(page, side, 20, side, 32);
        scroll.addView(page, FILL, WRAP);

        LinearLayout brand = row();
        ImageView mark = new ImageView(this);
        mark.setImageResource(R.drawable.mark);
        mark.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        brand.addView(mark, dp(39), dp(39));
        TextView name = text("Holosol", 24, WHITE, true);
        pad(name, 8, 0, 0, 0);
        brand.addView(name, weight());
        TextView tag = caption("RPC", MINT);
        tag.setBackground(shape(0xff16372f, 9, 0));
        pad(tag, 11, 6, 11, 6);
        brand.addView(tag);
        page.addView(brand, FILL, WRAP);

        LinearLayout panel = column();
        panel.setBackground(shape(PANEL, 25, LINE));
        pad(panel, 21, 22, 21, 22);
        top(page, panel, 26);
        status = caption("", MINT);
        panel.addView(status);
        hero = text("", 42, WHITE, true);
        hero.setLetterSpacing(-0.025f);
        hero.setMaxLines(1);
        hero.setHorizontallyScrolling(false);
        hero.setAutoSizeTextTypeUniformWithConfiguration(18, 43, 1, TypedValue.COMPLEX_UNIT_SP);
        hero.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        hero.setMinHeight(dp(62));
        hero.setGravity(Gravity.CENTER_VERTICAL);
        top(panel, hero, 9);
        detail = text("", 15, MUTED, false);
        top(panel, detail, 3);
        metrics = row();
        timing = metric(metrics, "Total time");
        quota = metric(metrics, "Free reads left");
        top(panel, metrics, 19);
        check = button("Check mainnet", true);
        check.setOnClickListener(v -> begin());
        top(page, check, 16);
        TextView terms = text("Uses one free Holosol read when available. Cross-checked with Solana public RPC. No payments.", 14, MUTED, false);
        terms.setGravity(Gravity.CENTER);
        pad(terms, 5, 0, 5, 0);
        top(page, terms, 11);

        LinearLayout session = row();
        session.addView(text("This session", 19, WHITE, true), weight());
        count = caption("", MINT);
        session.addView(count);
        top(page, session, 30);
        history = column();
        top(page, history, 5);
        top(page, caption("SOURCES", MUTED), 25);
        top(page, text("holosol.xyz/rpc  ·  Finalized slot and trial reads", 14, MUTED, false), 9);
        top(page, text("api.mainnet-beta.solana.com  ·  Chain and block", 14, MUTED, false), 5);
        setContentView(scroll);
        idle();
        showHistory();
    }

    private void idle() {
        show("SOLANA  /  FINALIZED SLOT", "Ready", "Tap to check mainnet and verify the block.", MINT);
    }

    private void unavailable(String reason) {
        show("SOLANA  /  MAINNET", "Unavailable", reason, WARN);
    }

    private void show(String label, String number, String line, int accent) {
        status.setText(label);
        status.setTextColor(accent);
        hero.setText(number);
        detail.setText(line);
        metrics.setVisibility(View.GONE);
        timing.setText("");
        quota.setText("");
        check.setEnabled(current == null);
        check.setAlpha(current == null ? 1f : 0.65f);
        check.setText(current == null ? "Check mainnet" : "Checking…");
    }

    private void begin() {
        if (current != null) return;
        ui.removeCallbacks(expire);
        OneShot job = new OneShot();
        current = job;
        show("SOLANA  /  MAINNET", "Checking…", "Reading Holosol and verifying the finalized block.", MINT);
        ui.postDelayed(timeout, Monitor.TIMEOUT_MS);
        io.execute(() -> {
            try {
                Monitor.Receipt receipt = Monitor.check(job, TIME);
                ui.post(() -> finishCheck(job, receipt, null));
            } catch (OneShot.Limited limited) {
                ui.post(() -> finishCheck(job, null, LIMITED));
            } catch (IOException | RuntimeException failure) {
                ui.post(() -> finishCheck(job, null, UNVERIFIED));
            } finally {
                job.close();
            }
        });
    }

    private void finishCheck(OneShot job, Monitor.Receipt r, String reason) {
        if (current != job) return;
        current = null;
        ui.removeCallbacks(timeout);
        long now = TIME.wallSeconds();
        if (r == null || now - r.blockTime > 120 || now - r.blockTime < -15) {
            unavailable(reason == null ? UNVERIFIED : reason);
            return;
        }
        receipts.add(0, r);
        if (receipts.size() > MAX_RECEIPTS) receipts.remove(receipts.size() - 1);
        show("✓  MAINNET VERIFIED", number(r.slot), "Finalized slot  ·  Checked " + time(r.checkedAt), MINT);
        timing.setText(number(r.elapsedMs) + " ms");
        quota.setText(number(r.remaining) + " / " + number(r.limit));
        metrics.setVisibility(View.VISIBLE);
        showHistory();
        ui.postDelayed(expire, Math.min(60, r.blockTime + 120 - now) * 1000);
    }

    private void showHistory() {
        history.removeAllViews();
        count.setText(receipts.isEmpty() ? "" : number(receipts.size()) +
                (receipts.size() == 1 ? " CHECK" : " CHECKS"));
        if (receipts.isEmpty()) {
            top(history, text("Verified checks appear here until you leave.", 15, MUTED, false), 10);
            return;
        }
        for (Monitor.Receipt r : receipts) {
            LinearLayout receipt = column();
            receipt.setBackground(shape(PANEL, 17, LINE));
            pad(receipt, 15, 13, 15, 13);
            TextView meta = text(time(r.checkedAt) + "   ·   " + number(r.elapsedMs) +
                    " ms   ·   " + number(r.remaining) + " / " + number(r.limit) + " left at check", 13, MUTED, false);
            receipt.addView(meta);
            LinearLayout actions = row();
            actions.addView(text("Slot " + number(r.slot), 16, WHITE, true), weight());
            Button copy = button("Copy hash", false);
            copy.setContentDescription("Copy blockhash for slot " + r.slot);
            copy.setOnClickListener(v -> {
                try {
                    ClipboardManager clipboard = getSystemService(ClipboardManager.class);
                    clipboard.setPrimaryClip(ClipData.newPlainText("Solana blockhash", r.hash));
                    copy.setText("Copied");
                    copy.postDelayed(() -> copy.setText("Copy hash"), 1600);
                } catch (RuntimeException blocked) {
                    copy.setText("Unavailable");
                }
            });
            actions.addView(copy);
            top(receipt, actions, 6);
            TextView hash = text(r.hash, 13, MUTED, false);
            hash.setTypeface(Typeface.MONOSPACE);
            hash.setBreakStrategy(android.text.Layout.BREAK_STRATEGY_SIMPLE);
            top(receipt, hash, 6);
            top(history, receipt, 10);
        }
        top(history, text("Last five verified checks on this screen.", 13, MUTED, false), 10);
    }

    @Override public Object onRetainNonConfigurationInstance() {
        return receipts.toArray(new Monitor.Receipt[0]);
    }

    @Override protected void onPause() {
        ui.removeCallbacks(timeout);
        ui.removeCallbacks(expire);
        if (current != null) {
            current.close();
            current = null;
            unavailable(UNVERIFIED);
        } else idle();
        super.onPause();
    }

    @Override protected void onDestroy() {
        io.shutdownNow();
        ui.removeCallbacksAndMessages(null);
        super.onDestroy();
    }

    private static String time(long seconds) {
        return DateTimeFormatter.ofPattern("MMM d, HH:mm:ss", Locale.US).withZone(ZoneId.systemDefault())
                .format(Instant.ofEpochSecond(seconds));
    }

    private static String number(long value) { return NumberFormat.getIntegerInstance(Locale.US).format(value); }

    private TextView metric(LinearLayout parent, String label) {
        LinearLayout column = column();
        column.addView(text(label, 13, MUTED, false));
        TextView value = text("", 19, WHITE, true);
        top(column, value, 3);
        parent.addView(column, weight());
        return value;
    }

    private TextView caption(String title, int color) {
        TextView value = text(title, 12, color, true);
        value.setLetterSpacing(0.09f);
        return value;
    }

    private Button button(String title, boolean primary) {
        Button button = new Button(this);
        button.setText(title);
        button.setAllCaps(false);
        button.setTextSize(primary ? 18 : 14);
        button.setTypeface(Typeface.DEFAULT_BOLD);
        button.setTextColor(primary ? INK : MINT);
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(0x30258f7f),
                shape(primary ? MINT : 0xff1c3839, primary ? 18 : 13, 0), null));
        button.setMinHeight(dp(primary ? 60 : 48));
        button.setMinimumHeight(dp(primary ? 60 : 48));
        pad(button, 12, 8, 12, 8);
        return button;
    }

    private TextView text(String content, int size, int color, boolean bold) {
        TextView view = new TextView(this);
        view.setText(content);
        view.setTextSize(size);
        view.setTextColor(color);
        view.setLineSpacing(dp(1), 1.06f);
        if (bold) view.setTypeface(Typeface.DEFAULT_BOLD);
        return view;
    }

    private GradientDrawable shape(int color, int radius, int edge) {
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(color);
        bg.setCornerRadius(dp(radius));
        if (edge != 0) bg.setStroke(dp(1), edge);
        return bg;
    }

    private LinearLayout column() {
        LinearLayout v = new LinearLayout(this);
        v.setOrientation(LinearLayout.VERTICAL);
        return v;
    }

    private LinearLayout row() {
        LinearLayout v = new LinearLayout(this);
        v.setOrientation(LinearLayout.HORIZONTAL);
        v.setGravity(Gravity.CENTER_VERTICAL);
        return v;
    }

    private LinearLayout.LayoutParams weight() { return new LinearLayout.LayoutParams(0, WRAP, 1f); }

    private void top(LinearLayout parent, View child, int gap) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(FILL, WRAP);
        lp.topMargin = dp(gap);
        parent.addView(child, lp);
    }

    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }

    private void pad(View v, int left, int top, int right, int bottom) {
        v.setPadding(dp(left), dp(top), dp(right), dp(bottom));
    }
}
