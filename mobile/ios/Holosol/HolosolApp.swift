import SwiftUI
import UIKit

// Explicitly select SwiftUI's iOS 17 property wrapper on SDKs that also
// export a compiler macro with the same name.
private typealias LocalState<Value> = SwiftUI.State<Value>

@main
struct HolosolApp: App {
    var body: some Scene {
        WindowGroup {
            MonitorScreen()
                .preferredColorScheme(.dark)
                .tint(Theme.mint)
        }
    }
}

private enum Theme {
    static let ink = Color(red: 0.025, green: 0.052, blue: 0.065)
    static let card = Color(red: 0.066, green: 0.109, blue: 0.124)
    static let mint = Color(red: 0.41, green: 0.97, blue: 0.76)
    static let muted = Color(red: 0.68, green: 0.76, blue: 0.77)
    static let amber = Color(red: 1, green: 0.78, blue: 0.51)
}

private struct Mark: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        func at(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x * rect.width, y: rect.minY + y * rect.height)
        }
        p.move(to: at(0.14, 0.11))
        p.addLine(to: at(0.14, 0.89))
        p.move(to: at(0.14, 0.68))
        p.addLine(to: at(0.86, 0.32))
        p.move(to: at(0.86, 0.11))
        p.addLine(to: at(0.86, 0.89))
        return p
    }
}

private extension Duration {
    var milliseconds: String {
        let ms = components.seconds * 1000 + components.attoseconds / 1_000_000_000_000_000
        return ms < 1 ? "<1 ms" : "\(ms) ms"
    }
}

private extension CheckFailure {
    var message: String {
        switch self {
        case .offline: "No connection. Check your network."
        case .timeout: "A source took too long to respond."
        case .limited: "A source reached its request limit. Try again later."
        case .noFreeRead: "No free read is available right now. Try again later."
        case .inconsistent: "The two sources could not confirm the same finalized block."
        case .stale: "This block is outside the verification window."
        case .unavailable: "The free check could not be completed."
        }
    }
}

private struct MonitorScreen: View {
    @LocalState private var busy = false
    @LocalState private var result: Receipt?
    @LocalState private var failure: CheckFailure?
    @LocalState private var history: [Receipt] = []
    @LocalState private var selected: Receipt?
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                HStack(spacing: 11) {
                    Mark().stroke(Theme.mint, style: StrokeStyle(lineWidth: 5.5, lineCap: .round))
                        .frame(width: 27, height: 27).accessibilityHidden(true)
                    Text("Holosol").font(.title.bold()).tracking(-0.9)
                    Spacer()
                    Text("RPC monitor").font(.subheadline.weight(.medium)).foregroundStyle(Theme.muted)
                }
                TimelineView(.periodic(from: .now, by: 1)) { tick in
                    overview(now: tick.date)
                }
                // At accessibility sizes a pinned disclosure would cover the result.
                if typeSize.isAccessibilitySize { disclosure }
                receiptList
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 18)
        }
        .background(Theme.ink.ignoresSafeArea())
        .safeAreaInset(edge: .bottom, spacing: 0) { action }
        .sheet(item: $selected) { ReceiptView(receipt: $0) }
    }

    private func overview(now: Date) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            Label("SOLANA MAINNET", systemImage: "square.3.layers.3d")
                .font(.caption.monospaced().weight(.semibold)).tracking(1.2)
                .foregroundStyle(Theme.mint)
            Group {
                if busy {
                    Text("Checking…").font(.largeTitle.bold())
                    Text("Reading a finalized slot and checking its blockhash.").foregroundStyle(Theme.muted)
                } else if let result, result.block.fresh(at: now) {
                    Text(String(result.observation.slot)).font(.system(.largeTitle, design: .rounded, weight: .bold))
                        .monospacedDigit().accessibilityLabel("Slot \(String(result.observation.slot))")
                    Label("Finalized slot verified", systemImage: "checkmark.seal.fill")
                        .font(.headline).foregroundStyle(Theme.mint)
                    Divider()
                    detail("Checked", result.timestamp.formatted(date: .omitted, time: .standard))
                    detail("Holosol response", result.readTime.milliseconds)
                    detail("Free reads left", "\(result.observation.remaining) of \(result.observation.limit)")
                } else if let reason = failure ?? (result == nil ? nil : .stale) {
                    Text("Unavailable").font(.largeTitle.bold()).foregroundStyle(Theme.amber)
                    Text(reason.message).foregroundStyle(Theme.muted)
                } else {
                    Text("Verify a slot").font(.largeTitle.bold()).tracking(-1)
                    Text("Compare the blockhash from Holosol with the finalized block at the same slot on Solana.")
                        .foregroundStyle(Theme.muted)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(22)
        .background {
            ZStack(alignment: .topTrailing) {
                LinearGradient(colors: [Color(red: 0.06, green: 0.19, blue: 0.17), Theme.card],
                               startPoint: .topTrailing, endPoint: .bottomLeading)
                Canvas { context, size in
                    for i in 0..<10 {
                        let width = CGFloat(50 + i * 13)
                        let box = CGRect(x: size.width - 22 - width / 2, y: -width / 2, width: width, height: width)
                        context.stroke(Path(ellipseIn: box), with: .color(Theme.mint.opacity(0.14)), lineWidth: 1)
                    }
                }
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 24).stroke(Theme.mint.opacity(0.18)))
    }

    private var disclosure: some View {
        Text("Uses one free Holosol read when available. Cross-checks with Solana’s public RPC. No payments.")
            .font(.footnote).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
    }

    private var action: some View {
        VStack(spacing: 13) {
            if !typeSize.isAccessibilitySize { disclosure }
            Button {
                Task { await check() }
            } label: {
                HStack(spacing: 10) {
                    if busy { ProgressView().tint(Theme.ink) }
                    else { Image(systemName: "waveform.path.ecg") }
                    Text(busy ? "Checking mainnet…" : "Check mainnet")
                }
                .font(.headline).foregroundStyle(Theme.ink)
                .frame(maxWidth: .infinity).padding(.vertical, 17)
                .background(Theme.mint, in: RoundedRectangle(cornerRadius: 16))
            }
            .buttonStyle(.plain).disabled(busy)
        }
        .padding(.horizontal, 20).padding(.vertical, 14)
        .background(Theme.ink)
        .overlay(alignment: .top) { Divider() }
    }

    private var receiptList: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("This session").font(.title3.bold())
            if history.isEmpty {
                Text("Verified checks will appear here. Tap a check to see its sources and copy the blockhash.")
                    .font(.subheadline).foregroundStyle(Theme.muted)
            } else {
                ForEach(history) { item in
                    Button { selected = item } label: {
                        HStack(spacing: 14) {
                            Image(systemName: "doc.text").foregroundStyle(Theme.mint)
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Slot \(String(item.observation.slot))").font(.body.monospacedDigit().weight(.medium))
                                Text(item.timestamp.formatted(date: .omitted, time: .standard))
                                    .font(.footnote).foregroundStyle(Theme.muted)
                            }
                            Spacer()
                            Text(item.readTime.milliseconds).font(.footnote.monospacedDigit())
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(Theme.muted)
                        }
                        .padding(15).background(Theme.card, in: RoundedRectangle(cornerRadius: 15))
                    }.buttonStyle(.plain)
                }
            }
        }
    }

    private func check() async {
        guard !busy else { return }
        busy = true
        result = nil
        failure = nil
        defer {
            busy = false
            let spoken = result.map { "Verified. Slot \($0.observation.slot)" }
                ?? "Unavailable. \((failure ?? .unavailable).message)"
            AccessibilityNotification.Announcement(spoken).post()
        }
        do {
            let receipt = try await MonitorRPC(transport: PublicHTTPS()).check()
            guard receipt.block.fresh(at: Date()) else { throw CheckFailure.stale }
            result = receipt
            history.insert(receipt, at: 0)
            history = Array(history.prefix(8))
        } catch let error as CheckFailure {
            failure = error
        } catch let error as URLError {
            failure = error.code == .timedOut ? .timeout : (error.code == .notConnectedToInternet ? .offline : .unavailable)
        } catch {
            failure = .unavailable
        }
    }
}

private func detail(_ title: String, _ value: String) -> some View {
    LabeledContent(title) { Text(value).monospacedDigit().foregroundStyle(.white) }
        .font(.subheadline).foregroundStyle(Theme.muted)
}

private struct ReceiptView: View {
    let receipt: Receipt
    @Environment(\.dismiss) private var dismiss
    @LocalState private var copied = false

    var body: some View {
        NavigationStack {
            List {
                Section("Verified at the time of this check") {
                    detail("Slot", String(receipt.observation.slot))
                    detail("Checked", receipt.timestamp.formatted(date: .abbreviated, time: .standard))
                    detail("Block time", receipt.block.time.formatted(date: .abbreviated, time: .standard))
                    detail("Block height", String(receipt.block.height))
                    detail("Last valid height", String(receipt.observation.lastValidHeight))
                    detail("Holosol response", receipt.readTime.milliseconds)
                    detail("Total time", receipt.totalTime.milliseconds)
                    detail("Free reads left", "\(receipt.observation.remaining) of \(receipt.observation.limit)")
                }
                Section("Matching blockhash") {
                    Text(receipt.observation.hash).font(.body.monospaced())
                    Button {
                        UIPasteboard.general.setItems([["public.utf8-plain-text": receipt.observation.hash]],
                            options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
                        copied = true
                    } label: {
                        Label(copied ? "Copied" : "Copy blockhash", systemImage: copied ? "checkmark" : "doc.on.doc")
                    }
                }
                Section("Sources") {
                    Text("holosol.xyz/rpc\ngetLatestBlockhash").font(.subheadline.monospaced())
                    Text("api.mainnet-beta.solana.com\ngetGenesisHash · getBlock").font(.subheadline.monospaced())
                }
                Section("Mainnet genesis hash") {
                    Text(receipt.genesis).font(.footnote.monospaced())
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.ink)
            .navigationTitle("Check details").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }
}
