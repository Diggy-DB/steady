import CryptoKit
import Foundation
import SyncCore

// Steady's side: the to-do list in Supabase, read and changed as the signed-in user (the website's public anon key and
// the user's own login, so the database's row rules apply; never an admin key). The login is the app's own: signed
// in with Google once ("connect"), then kept fresh with its refresh token.

struct SyncError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

enum Paths {
    static let home = FileManager.default.homeDirectoryForCurrentUser
    static let support = home.appendingPathComponent("Library/Application Support/Steady Reminders Sync")
    static let config = support.appendingPathComponent("config.json")
    static let session = support.appendingPathComponent("session.json")
    static let state = support.appendingPathComponent("state.json")

    /// Writes a file only this user can read.
    static func write(_ data: Data, to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        try data.write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }
}

/// Written by install.sh from the website's settings: the project's address and its public anon key.
struct Config: Codable {
    var supabaseURL: String
    var anonKey: String
    var listName: String?

    static func load() throws -> Config {
        guard let data = try? Data(contentsOf: Paths.config) else {
            throw SyncError("no settings at \(Paths.config.path); run install.sh first")
        }
        return try JSONDecoder().decode(Config.self, from: data)
    }
}

struct Session: Codable {
    var accessToken: String
    var refreshToken: String
    var expiresAt: Double
    var userId: String

    /// From the sign-in server's answer (a new login, or a refreshed one).
    static func from(_ data: Data) throws -> Session {
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let access = json["access_token"] as? String, let refresh = json["refresh_token"] as? String else {
            throw SyncError("the sign-in answer had no login in it")
        }
        let expiresAt = (json["expires_at"] as? Double)
            ?? Date().timeIntervalSince1970 + ((json["expires_in"] as? Double) ?? 3600)
        let userId = (json["user"] as? [String: Any])?["id"] as? String ?? ""
        return Session(accessToken: access, refreshToken: refresh, expiresAt: expiresAt, userId: userId)
    }

    static func load() -> Session? {
        guard let data = try? Data(contentsOf: Paths.session) else { return nil }
        return try? JSONDecoder().decode(Session.self, from: data)
    }

    func save() throws { try Paths.write(try JSONEncoder().encode(self), to: Paths.session) }
}

/// Where tasks and events come from: Steady itself, or a file (for trying the app out without touching the real
/// to-do list).
protocol TaskBackend {
    /// Tasks from that day on, tasks that aren't done (however old), and the ones already linked.
    func tasks(from day: String, including ids: [Int64]) async throws -> [SteadyTask]
    func update(_ change: TaskChange) async throws
    func create(_ fields: Fields) async throws -> Int64
    func delete(_ id: Int64) async throws
    /// Events that may happen on that day: repeating ones, and one-off ones going on then.
    func events(on day: String) async throws -> [SteadyEvent]
    /// The events done on that day ("Doing" isn't done: not ticked in Reminders, like a task in progress).
    func checks(on day: String) async throws -> Set<Int64>
    func setCheck(_ check: EventCheck) async throws
}

final class SteadyBackend: TaskBackend {
    let config: Config
    private var session: Session

    init(config: Config) throws {
        guard let session = Session.load() else {
            throw SyncError("not signed in to Steady; run: steady-reminders-sync connect")
        }
        self.config = config
        self.session = session
    }

    func tasks(from day: String, including ids: [Int64]) async throws -> [SteadyTask] {
        // Calendar-import tasks (Canvas, D2L, ...) follow their own calendar, so they stay out.
        var query = "rest/v1/tasks?select=task_id,name,date,status,updated_at&import_id=is.null"
        query += "&or=(date.gte.\(day),status.neq.COMPLETED"
            + (ids.isEmpty ? ")" : ",task_id.in.(\(ids.map(String.init).joined(separator: ","))))")
        let data = try await request("GET", query)
        guard let rows = try JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            throw SyncError("Steady's task list wasn't a list")
        }
        return rows.compactMap { row in
            guard let id = (row["task_id"] as? NSNumber)?.int64Value, let name = row["name"] as? String,
                  let date = row["date"] as? String, let status = row["status"] as? String else { return nil }
            return SteadyTask(id: id, name: name, date: date, status: status,
                              updatedAt: (row["updated_at"] as? String).flatMap(timestamp))
        }
    }

    func update(_ change: TaskChange) async throws {
        var body: [String: Any] = [:]
        if let name = change.name { body["name"] = name }
        if let date = change.date { body["date"] = date }
        if let status = change.status { body["status"] = status }
        _ = try await request("PATCH", "rest/v1/tasks?task_id=eq.\(change.taskId)",
                              body: try JSONSerialization.data(withJSONObject: body), prefer: "return=minimal")
    }

    func create(_ fields: Fields) async throws -> Int64 {
        let body: [String: Any] = ["name": fields.name, "date": fields.date,
                                   "status": fields.done ? "COMPLETED" : "NOT_STARTED"]
        let data = try await request("POST", "rest/v1/tasks?select=task_id",
                                     body: try JSONSerialization.data(withJSONObject: body), prefer: "return=representation")
        guard let rows = try JSONSerialization.jsonObject(with: data) as? [[String: Any]],
              let id = (rows.first?["task_id"] as? NSNumber)?.int64Value else {
            throw SyncError("Steady didn't say which task it made")
        }
        return id
    }

    func delete(_ id: Int64) async throws {
        _ = try await request("DELETE", "rest/v1/tasks?task_id=eq.\(id)", prefer: "return=minimal")
    }

    func events(on day: String) async throws -> [SteadyEvent] {
        let data = try await request("GET", "rest/v1/calendar_events?select=event_id,name,start_date,start_time,end_date,"
                                     + "end_time,recurrence_rule&start_date=lte.\(day)&or=(recurrence_rule.not.is.null,end_date.gte.\(day))")
        guard let rows = try JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            throw SyncError("Steady's calendar wasn't a list")
        }
        return rows.compactMap { row in
            guard let id = (row["event_id"] as? NSNumber)?.int64Value, let name = row["name"] as? String,
                  let startDate = row["start_date"] as? String, let startTime = row["start_time"] as? String else { return nil }
            return SteadyEvent(id: id, name: name, startDate: startDate, startTime: startTime,
                               endDate: row["end_date"] as? String ?? startDate, endTime: row["end_time"] as? String ?? startTime,
                               rule: row["recurrence_rule"] as? String)
        }
    }

    func checks(on day: String) async throws -> Set<Int64> {
        let data = try await request("GET", "rest/v1/event_checks?select=event_id&date=eq.\(day)&status=eq.COMPLETED")
        let rows = try JSONSerialization.jsonObject(with: data) as? [[String: Any]] ?? []
        return Set(rows.compactMap { ($0["event_id"] as? NSNumber)?.int64Value })
    }

    func setCheck(_ check: EventCheck) async throws {
        if check.done {  // Done, also if it was Doing
            let body = try JSONSerialization.data(withJSONObject: ["event_id": check.eventId, "date": check.date, "status": "COMPLETED"])
            _ = try await request("POST", "rest/v1/event_checks?on_conflict=user_id,event_id,date", body: body,
                                  prefer: "resolution=merge-duplicates,return=minimal")
        } else {  // unticked in Reminders: back to To do, but a Doing set in Steady meanwhile stays
            _ = try await request("DELETE", "rest/v1/event_checks?event_id=eq.\(check.eventId)&date=eq.\(check.date)"
                                  + "&status=eq.COMPLETED", prefer: "return=minimal")
        }
    }

    /// The access token, refreshed a couple of minutes before it runs out (or now, if forced).
    private func token(force: Bool = false) async throws -> String {
        if !force && Date().timeIntervalSince1970 < session.expiresAt - 120 { return session.accessToken }
        var request = URLRequest(url: URL(string: "\(config.supabaseURL)/auth/v1/token?grant_type=refresh_token")!)
        request.httpMethod = "POST"
        request.setValue(config.anonKey, forHTTPHeaderField: "apikey")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["refresh_token": session.refreshToken])
        request.timeoutInterval = 30
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if (400..<500).contains(status) {
            throw SyncError("the Steady login ran out or was signed out (\(status)); run: steady-reminders-sync connect")
        }
        guard status == 200 else { throw SyncError("couldn't refresh the Steady login (\(status))") }
        var fresh = try Session.from(data)
        if fresh.userId.isEmpty { fresh.userId = session.userId }
        session = fresh
        try session.save()  // the old refresh token is used up now
        return session.accessToken
    }

    private func request(_ method: String, _ path: String, body: Data? = nil, prefer: String? = nil,
                         retried: Bool = false) async throws -> Data {
        guard let url = URL(string: "\(config.supabaseURL)/\(path)") else { throw SyncError("bad address: \(path)") }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 30
        request.setValue(config.anonKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer \(try await token(force: retried))", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let prefer { request.setValue(prefer, forHTTPHeaderField: "Prefer") }
        request.httpBody = body
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 && !retried {  // the token was turned down: refresh it once and try again
            return try await self.request(method, path, body: body, prefer: prefer, retried: true)
        }
        guard (200..<300).contains(status) else {
            let text = String(decoding: data.prefix(300), as: UTF8.self)
            throw SyncError("Steady answered \(status) to \(method) \(path.prefix(40)): \(text)")
        }
        return data
    }
}

/// Postgres timestamps ("2026-12-20T06:59:52.123456+00:00"), to the millisecond.
func timestamp(_ text: String) -> Date? {
    let trimmed = text.replacingOccurrences(of: #"(\.\d{3})\d+"#, with: "$1", options: .regularExpression)
    let format = ISO8601DateFormatter()
    format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = format.date(from: trimmed) { return date }
    format.formatOptions = [.withInternetDateTime]
    return format.date(from: trimmed)
}

/// Tasks, events and ticks in a JSON file ({"tasks": [...], "events": [...], "checks": [...]}, rows like Steady's), for
/// trying the app out against a test list without touching the real to-do list.
final class FileBackend: TaskBackend {
    struct Row: Codable {
        var task_id: Int64
        var name: String
        var date: String
        var status: String
        var updated_at: Date?
    }

    struct EventRow: Codable {
        var event_id: Int64
        var name: String
        var start_date: String
        var start_time: String
        var end_date: String
        var end_time: String
        var recurrence_rule: String?
    }

    struct CheckRow: Codable, Equatable {
        var event_id: Int64
        var date: String
        var status: String?  // nil: a tick from before Doing existed (Done)
    }

    struct Contents: Codable {
        var tasks: [Row] = []
        var events: [EventRow]? = []
        var checks: [CheckRow]? = []
    }

    let url: URL
    init(url: URL) { self.url = url }

    private func load() throws -> Contents {
        guard let data = try? Data(contentsOf: url) else { return Contents() }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try decoder.decode(Contents.self, from: data)
    }

    private func save(_ contents: Contents) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        try encoder.encode(contents).write(to: url, options: .atomic)
    }

    func tasks(from day: String, including ids: [Int64]) async throws -> [SteadyTask] {
        try load().tasks.filter { $0.date >= day || $0.status != "COMPLETED" || ids.contains($0.task_id) }
            .map { SteadyTask(id: $0.task_id, name: $0.name, date: $0.date, status: $0.status, updatedAt: $0.updated_at) }
    }

    func update(_ change: TaskChange) async throws {
        var contents = try load()
        guard let i = contents.tasks.firstIndex(where: { $0.task_id == change.taskId }) else { return }
        if let name = change.name { contents.tasks[i].name = name }
        if let date = change.date { contents.tasks[i].date = date }
        if let status = change.status { contents.tasks[i].status = status }
        contents.tasks[i].updated_at = Date()
        try save(contents)
    }

    func create(_ fields: Fields) async throws -> Int64 {
        var contents = try load()
        let id = (contents.tasks.map(\.task_id).max() ?? 0) + 1
        contents.tasks.append(Row(task_id: id, name: fields.name, date: fields.date,
                                  status: fields.done ? "COMPLETED" : "NOT_STARTED", updated_at: Date()))
        try save(contents)
        return id
    }

    func delete(_ id: Int64) async throws {
        var contents = try load()
        contents.tasks.removeAll { $0.task_id == id }
        try save(contents)
    }

    func events(on day: String) async throws -> [SteadyEvent] {
        (try load().events ?? []).map {
            SteadyEvent(id: $0.event_id, name: $0.name, startDate: $0.start_date, startTime: $0.start_time,
                        endDate: $0.end_date, endTime: $0.end_time, rule: $0.recurrence_rule)
        }
    }

    func checks(on day: String) async throws -> Set<Int64> {
        Set((try load().checks ?? []).filter { $0.date == day && ($0.status ?? "COMPLETED") == "COMPLETED" }.map(\.event_id))
    }

    func setCheck(_ check: EventCheck) async throws {
        var contents = try load()
        let same = { (row: CheckRow) in row.event_id == check.eventId && row.date == check.date }
        var checks = contents.checks ?? []
        if check.done {
            checks.removeAll(where: same)
            checks.append(CheckRow(event_id: check.eventId, date: check.date, status: "COMPLETED"))
        } else {
            checks.removeAll { same($0) && ($0.status ?? "COMPLETED") == "COMPLETED" }
        }
        contents.checks = checks
        try save(contents)
    }
}

// Signing in: Google, through Steady's sign-in server, back to this Mac (PKCE: the code that comes back is useless
// without the secret this app keeps). The address it comes back to must be in Supabase's allowed redirect URLs.

let callbackPort: UInt16 = 47321
let callbackAddress = "http://127.0.0.1:\(callbackPort)/callback"

func base64url(_ data: Data) -> String {
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
}

func connect(config: Config) async throws {
    let verifier = base64url(Data((0..<48).map { _ in UInt8.random(in: 0...255) }))
    let challenge = base64url(Data(SHA256.hash(data: Data(verifier.utf8))))
    var address = URLComponents(string: "\(config.supabaseURL)/auth/v1/authorize")!
    address.queryItems = [URLQueryItem(name: "provider", value: "google"),
                          URLQueryItem(name: "redirect_to", value: callbackAddress),
                          URLQueryItem(name: "code_challenge", value: challenge),
                          URLQueryItem(name: "code_challenge_method", value: "s256")]
    let server = try CallbackServer(port: callbackPort)
    let open = Process()
    open.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    open.arguments = [address.url!.absoluteString]
    try open.run()
    print("Sign in with Google in the browser window that just opened (waiting up to 5 minutes)...")
    let code = try server.waitForCode(timeout: 300)

    var request = URLRequest(url: URL(string: "\(config.supabaseURL)/auth/v1/token?grant_type=pkce")!)
    request.httpMethod = "POST"
    request.setValue(config.anonKey, forHTTPHeaderField: "apikey")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: ["auth_code": code, "code_verifier": verifier])
    let (data, response) = try await URLSession.shared.data(for: request)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else {
        throw SyncError("Steady didn't accept the sign-in: \(String(decoding: data.prefix(300), as: UTF8.self))")
    }
    try Session.from(data).save()
}

/// A one-request web server on 127.0.0.1 that waits for the browser to come back with the sign-in code.
final class CallbackServer {
    private let socket: Int32

    init(port: UInt16) throws {
        socket = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard socket >= 0 else { throw SyncError("couldn't open a socket") }
        var yes: Int32 = 1
        setsockopt(socket, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(socket, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        guard bound == 0, listen(socket, 4) == 0 else {
            close(socket)
            throw SyncError("port \(port) is busy (is another sign-in waiting?)")
        }
    }

    deinit { close(socket) }

    func waitForCode(timeout: TimeInterval) throws -> String {
        let deadline = Date().addingTimeInterval(timeout)
        while true {
            let left = deadline.timeIntervalSinceNow
            guard left > 0 else {
                throw SyncError("no sign-in came back; check that \(callbackAddress) is in Supabase's Redirect URLs")
            }
            var waiting = pollfd(fd: socket, events: Int16(POLLIN), revents: 0)
            guard poll(&waiting, 1, Int32(left * 1000)) > 0 else { continue }
            let client = accept(socket, nil, nil)
            guard client >= 0 else { continue }
            defer { close(client) }
            var buffer = [UInt8](repeating: 0, count: 16_384)
            let count = read(client, &buffer, buffer.count)
            let firstLine = String(decoding: buffer.prefix(max(0, count)), as: UTF8.self).split(separator: "\r\n").first ?? ""
            let target = firstLine.split(separator: " ").dropFirst().first.map(String.init) ?? ""
            let items = URLComponents(string: "http://127.0.0.1\(target)")?.queryItems ?? []
            let code = items.first { $0.name == "code" }?.value
            let problem = items.first { $0.name == "error_description" }?.value
            guard target.hasPrefix("/callback"), code != nil || problem != nil else {
                reply(client, status: "404 Not Found", text: "Not found")
                continue
            }
            if let code {
                reply(client, status: "200 OK", text: "Steady Reminders Sync is signed in. You can close this tab.")
                return code
            }
            reply(client, status: "200 OK", text: "Sign-in didn't work: \(problem ?? "")")
            throw SyncError("sign-in didn't work: \(problem ?? "")")
        }
    }

    private func reply(_ client: Int32, status: String, text: String) {
        let page = "<!doctype html><meta charset=utf-8><title>Steady</title>"
            + "<p style=\"font:16px system-ui;margin:3em\">\(text)</p>"
        let response = "HTTP/1.1 \(status)\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(page.utf8.count)"
            + "\r\nConnection: close\r\n\r\n\(page)"
        _ = response.withCString { write(client, $0, strlen($0)) }
    }
}
