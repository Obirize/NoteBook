using System.IO;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace Notlar.Sync;

// Attachment files between the PC and one phone. They travel as they are stored (encrypted), 256 KB per binary frame.
// A file from the phone is written to "<id>.bin.part" as it comes. If the link drops, what arrived stays, and the next
// request tells the phone how much is already here, so a video of several gigabytes carries on instead of starting over.
public sealed partial class SyncSession
{
    private (string Id, long Size, FileStream Stream)? receiving;
    private int receivedPercent;
    // Files asked of this phone that have not arrived yet. Each is asked for once, and the PC's tile shows it as on its
    // way (SyncService.Incoming) rather than missing.
    private readonly HashSet<string> awaited = [];
    private const int FileChunk = 256 * 1024;
    // The largest file a phone may send: 4 GB of content (the phone's own limit) plus what encryption adds to it.
    private const long MaxFile = 4L * 1024 * 1024 * 1024, MaxSealed = 24 + MaxFile + MaxFile / AttachmentStore.ChunkSize * 16;

    // The files of these notes that the PC lacks. A photo the phone has just added is asked for along with the note
    // that carries it, instead of after the phone's next full manifest.
    private async Task<List<string>> MissingFiles(IReadOnlyList<string> noteIds) =>
        (await host.NotesAsync(noteIds)).SelectMany(n => n.Attachments).Where(a => !host.Attachments.Exists(a)).Select(a => a.Id).Distinct().ToList();
    private async Task RequestFiles(IEnumerable<string> ids, CancellationToken token)
    {
        var wanted = ids.Where(awaited.Add).ToList();
        if (wanted.Count == 0) return;
        foreach (var id in wanted) service.Expect(id, 0);
        var have = new JsonObject();
        foreach (var id in wanted) if (PartLength(id) is long length and > 0) have[id] = length;
        await Send(new JsonObject { ["t"] = "want-files", ["ids"] = new JsonArray(wanted.Select(w => (JsonNode)w).ToArray()), ["have"] = have }, token);
    }
    // The file is no longer coming from this phone: it arrived, it was refused, or the phone has no copy either.
    private void Settle(string id) { if (awaited.Remove(id)) service.Settle(id); }
    private void SettleAll() { DropReceiving(keep: true); foreach (var id in awaited.ToList()) Settle(id); }
    private string PartPath(string id) => Path.Combine(host.Attachments.Directory, id + ".bin.part");
    private long? PartLength(string id) { try { var info = new FileInfo(PartPath(id)); return info.Exists ? info.Length : null; } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; } }

    private async Task SendFile(string id, CancellationToken token)
    {
        var attachment = await host.AttachmentAsync(id);
        if (attachment == null || !host.Attachments.Exists(attachment)) return;
        string path = host.Attachments.PathFor(attachment);
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 16, FileOptions.SequentialScan);
        await Send(new JsonObject { ["t"] = "file", ["id"] = id, ["size"] = stream.Length }, token);
        var buffer = new byte[FileChunk]; int read;
        while ((read = await stream.ReadAsync(buffer, token)) > 0) await SendFrame(buffer.AsMemory(0, read), WebSocketMessageType.Binary, token);
        await Send(new JsonObject { ["t"] = "file-end", ["id"] = id }, token);
    }
    private async Task StartFile(JsonObject message)
    {
        DropReceiving(keep: true);
        string id = message["id"]!.GetValue<string>(); long size = message["size"]!.GetValue<long>(), from = message["from"]?.GetValue<long>() ?? 0;
        if (id.Length != 32 || !id.All(char.IsAsciiHexDigitLower) || size < 24 || size > MaxSealed || await host.AttachmentAsync(id) == null) { Settle(id); return; }
        Directory.CreateDirectory(host.Attachments.Directory);
        // The phone carries on only from exactly where this file stops; anything else starts it afresh.
        bool resume = from > 0 && from < size && PartLength(id) == from;
        if (from > 0 && !resume) { Settle(id); return; }
        FileStream stream;
        try { stream = new FileStream(PartPath(id), resume ? FileMode.Open : FileMode.Create, FileAccess.ReadWrite, FileShare.None, 1 << 16); }
        catch (IOException) { Settle(id); return; }
        stream.Seek(0, SeekOrigin.End);
        receiving = (id, size, stream);
        receivedPercent = (int)(stream.Length * 100 / size);
    }
    private void DropReceiving(bool keep = false)
    {
        if (receiving == null) return;
        var (id, _, stream) = receiving.Value; receiving = null;
        stream.Dispose(); if (!keep) TryDelete(stream.Name); Settle(id);
    }
    private async Task ReceiveChunk(byte[] chunk)
    {
        if (receiving == null) return;
        var (id, size, stream) = receiving.Value;
        if (stream.Length + chunk.Length > size) { DropReceiving(); return; }
        await stream.WriteAsync(chunk);
        // The tile counts along in whole percents; a frame that moves no number tells nobody.
        int percent = (int)(stream.Length * 100 / size);
        if (percent != receivedPercent && awaited.Contains(id)) { receivedPercent = percent; service.Expect(id, percent); }
    }
    // The file is only kept when it decrypts under the key the note carries: a wrong or damaged file never lands.
    private async Task FinishFile()
    {
        if (receiving == null) return;
        bool kept = false;
        var (id, size, stream) = receiving.Value; receiving = null;
        string part = stream.Name, final = Path.Combine(host.Attachments.Directory, id + ".bin");
        try
        {
            if (stream.Length != size) return;
            var attachment = await host.AttachmentAsync(id);
            if (attachment == null) return;
            stream.Position = 0;
            AttachmentStore.Decrypt(stream, Stream.Null, attachment.Key, id);
            stream.Dispose();
            File.Move(part, final, true); kept = true;
        }
        catch (Exception ex) when (ex is CryptographicException or IOException) { }
        finally { stream.Dispose(); TryDelete(part); Settle(id); }
        // The phone hears that the file is safe here: one too large for it to open gives its space back there.
        if (kept) await Send(new JsonObject { ["t"] = "file-ok", ["id"] = id }, closed.Token);
    }
    private static void TryDelete(string path) { try { if (File.Exists(path)) File.Delete(path); } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { } }
}
