using System.Security.Cryptography;
using System.Text.Json;

namespace DevStation.Launcher;

internal sealed class SetupFailure(string code) : Exception
{
    internal string Code { get; } = code;
}

internal sealed class JsonPipe(Stream input, Stream output, CancellationToken stop)
{
    internal async Task<JsonDocument> ReadAsync()
    {
        byte[] bytes = new byte[64_000];
        try
        {
            // Read through a buffered pipe, stopping at the framing boundary.
            int count = 0;
            while (count < bytes.Length)
            {
                int read = await input.ReadAsync(bytes.AsMemory(count, 1), stop);
                if (read != 1) throw new EndOfStreamException();
                if (bytes[count] == '\n')
                {
                    var document = Parse(bytes.AsSpan(0, count));
                    try { RejectDuplicates(document.RootElement); return document; }
                    catch { document.Dispose(); throw; }
                }
                count++;
            }
            throw new InvalidDataException();
        }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    private static JsonDocument Parse(ReadOnlySpan<byte> bytes)
    {
        var reader = new Utf8JsonReader(bytes, new JsonReaderOptions { MaxDepth = 8 });
        var document = JsonDocument.ParseValue(ref reader);
        try
        {
            if (reader.Read()) throw new InvalidDataException();
            return document;
        }
        catch { document.Dispose(); throw; }
    }

    private static void RejectDuplicates(JsonElement element)
    {
        if (element.ValueKind == JsonValueKind.Object)
        {
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var property in element.EnumerateObject())
            {
                if (!seen.Add(property.Name)) throw new InvalidDataException();
                RejectDuplicates(property.Value);
            }
        }
        else if (element.ValueKind == JsonValueKind.Array)
            foreach (var item in element.EnumerateArray()) RejectDuplicates(item);
    }

    internal async Task SendAsync<T>(T value)
    {
        byte[] bytes = StrictJson.Write(value);
        try
        {
            if (bytes.Length is < 1 or >= 64_000) throw new InvalidDataException();
            await output.WriteAsync(bytes, stop);
            await output.WriteAsync("\n"u8.ToArray(), stop);
            await output.FlushAsync(stop);
        }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }
}

internal sealed class ProvisioningClient(string path, string manifestHash)
{
    private const string NodePath = "node/node.exe";
    private const string ScriptPath = "scripts/windows-sqlite-maintenance.mjs";
    private const string NodeSha256 = "247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a";

    internal async Task<JsonElement> CallAsync(string operation, object input, Action<JsonElement> checkpoint, CancellationToken stop)
    {
        using var pins = new DirectoryPins(path);
        string manifest = Path.Combine(path, "runtime-manifest.json");
        using var manifestStream = new FileStream(
            PrivateFiles.OpenChecked(manifest, false, 0x80000000, FileShare.Read), FileAccess.Read);
        if (manifestStream.Length is < 1 or > 16 * 1024 * 1024) throw new SetupFailure("RUNTIME_INVALID");
        byte[] manifestBytes = new byte[manifestStream.Length];
        manifestStream.ReadExactly(manifestBytes);
        if (StrictJson.Digest(manifestBytes) != manifestHash) throw new SetupFailure("RUNTIME_INVALID");
        using var metadata = JsonDocument.Parse(manifestBytes);
        var files = metadata.RootElement.GetProperty("files");
        using var node = Hold(NodePath);
        using var script = Hold(ScriptPath);
        string nodeFile = Path.Combine(path, NodePath.Replace('/', '\\'));
        string scriptFile = Path.Combine(path, ScriptPath.Replace('/', '\\'));
        using var nodePins = new DirectoryPins(Path.GetDirectoryName(nodeFile)!);
        using var scriptPins = new DirectoryPins(Path.GetDirectoryName(scriptFile)!);

        var standard = LauncherConfiguration.StandardEnvironment();
        var environment = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (string name in new[] { "SystemRoot", "windir", "SystemDrive", "COMSPEC", "TEMP", "TMP", "LOCALAPPDATA", "APPDATA", "USERPROFILE" })
            if (standard.TryGetValue(name, out string? value)) environment[name] = value;
        environment["PATH"] = Environment.SystemDirectory;
        environment["NODE_ENV"] = "production";
        using var owned = OwnedProcess.Create(nodeFile, ["--experimental-transform-types", scriptFile], path,
            environment, redirectOutput: true);
        var (incoming, outgoing) = owned.StartProtocol();
        using var response = new BufferedStream(incoming);
        var result = await Exchange(new JsonPipe(response, outgoing, stop)).WaitAsync(stop);
        while (!owned.Exited) await Task.Delay(50, stop);
        if (owned.ExitStatus() != "00000000" || owned.ActiveProcesses != 0)
            throw new SetupFailure("PROVISIONER_FAILED");
        return result;

        async Task<JsonElement> Exchange(JsonPipe protocol)
        {
            int last = 0;
            await protocol.SendAsync(new { operation, input });
            while (true)
            {
                using var frame = await protocol.ReadAsync();
                var message = frame.RootElement;
                if (message.GetProperty("type").GetString() == "checkpoint")
                {
                    StrictJson.Fields(message, "type", "id", "state");
                    int id = message.GetProperty("id").GetInt32();
                    if (id != ++last) throw new SetupFailure("PROVISIONER_PROTOCOL");
                    checkpoint(message.GetProperty("state"));
                    await protocol.SendAsync(new { type = "ack", id });
                    continue;
                }
                if (message.GetProperty("type").GetString() != "result") throw new SetupFailure("PROVISIONER_PROTOCOL");
                StrictJson.Fields(message, "type", "result");
                return message.GetProperty("result").Clone();
            }
        }

        FileStream Hold(string relative)
        {
            string file = Path.Combine(path, relative.Replace('/', '\\'));
            using var ancestors = new DirectoryPins(Path.GetDirectoryName(file)!);
            var stream = new FileStream(PrivateFiles.OpenChecked(file, false, 0x80000000, FileShare.Read), FileAccess.Read);
            try
            {
                string digest = Convert.ToHexStringLower(SHA256.HashData(stream));
                var entry = files.EnumerateArray().Single(item => item.GetProperty("path").GetString() == relative);
                if (stream.Length != entry.GetProperty("size").GetInt64() ||
                    digest != entry.GetProperty("sha256").GetString() ||
                    (relative == NodePath && digest != NodeSha256))
                    throw new SetupFailure("RUNTIME_INVALID");
                return stream;
            }
            catch { stream.Dispose(); throw; }
        }
    }
}
