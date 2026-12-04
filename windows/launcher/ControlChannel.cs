using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace DevStation.Launcher;

internal sealed record RuntimeBootstrap(string Role, string Generation, string Name, string Key)
{
    internal static RuntimeBootstrap Create(string role, string generation) =>
        new(role, generation, "DevStation.runtime." + Guid.NewGuid().ToString("N"),
            Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)));
}

internal sealed class ControlChannel(Stream stream, byte[] key, string context) : IDisposable
{
    private const int MaxFrameBytes = 16 * 1024;
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly SemaphoreSlim writer = new(1, 1);
    private string session = context;
    private int sent, received;
    private sealed record Handshake(string? Nonce, string? Proof = null);
    private sealed record SignedFrame(int Sequence, string Payload, string Proof);

    internal static async Task<ControlChannel> AcceptAsync(Stream stream, RuntimeBootstrap bootstrap, CancellationToken stop)
    {
        byte[] key = Convert.FromHexString(bootstrap.Key);
        var channel = new ControlChannel(stream, key, $"{bootstrap.Role}|{bootstrap.Generation}");
        try
        {
            string nonce = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
            await WriteFrameAsync(stream, new Handshake(nonce), stop);
            var answer = await ReadFrameAsync<Handshake>(stream, stop);
            if (answer.Nonce is not { Length: 64 } client || !client.All(Uri.IsHexDigit) ||
                !channel.Matches($"client|{nonce}|{client}", answer.Proof))
                throw new UnauthorizedAccessException("Runtime client authentication failed.");
            await WriteFrameAsync(stream, new Handshake(null, channel.Proof($"server|{nonce}|{client}")), stop);
            channel.session = $"{channel.session}|{nonce}|{client}";
            return channel;
        }
        catch
        {
            channel.Dispose();
            throw;
        }
    }

    internal async Task SendAsync<T>(T message, CancellationToken stop)
    {
        await writer.WaitAsync(stop);
        try
        {
            string payload = Convert.ToBase64String(JsonSerializer.SerializeToUtf8Bytes(message, Json));
            int sequence = checked(++sent);
            await WriteFrameAsync(stream, new SignedFrame(sequence, payload, Proof($"out|{sequence}|{payload}")), stop);
        }
        finally
        {
            writer.Release();
        }
    }

    internal async Task<JsonElement> ReadAsync(CancellationToken stop)
    {
        var frame = await ReadFrameAsync<SignedFrame>(stream, stop);
        if (frame.Sequence != checked(received + 1) ||
            frame.Payload is null || !Matches($"in|{frame.Sequence}|{frame.Payload}", frame.Proof))
            throw new UnauthorizedAccessException("Runtime frame authentication failed.");
        received++;
        return JsonSerializer.Deserialize<JsonElement>(Convert.FromBase64String(frame.Payload), Json);
    }

    private string Proof(string value) =>
        Convert.ToHexStringLower(HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(session + "|" + value)));

    private bool Matches(string value, string? actual) => actual is { Length: 64 } &&
        CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(Proof(value)), Encoding.UTF8.GetBytes(actual));

    internal static async Task<T> ReadFrameAsync<T>(Stream source, CancellationToken stop)
    {
        var header = new byte[4];
        await source.ReadExactlyAsync(header, stop);
        int length = BinaryPrimitives.ReadInt32BigEndian(header);
        if (length is <= 0 or > MaxFrameBytes) throw new InvalidDataException("Invalid runtime frame size.");
        var body = new byte[length];
        await source.ReadExactlyAsync(body, stop);
        return JsonSerializer.Deserialize<T>(body, Json) ?? throw new InvalidDataException("Invalid runtime frame.");
    }

    internal static async Task WriteFrameAsync<T>(Stream destination, T value, CancellationToken stop)
    {
        byte[] body = JsonSerializer.SerializeToUtf8Bytes(value, Json);
        if (body.Length is <= 0 or > MaxFrameBytes) throw new InvalidDataException("Invalid runtime frame size.");
        var frame = new byte[body.Length + 4];
        BinaryPrimitives.WriteInt32BigEndian(frame, body.Length);
        body.CopyTo(frame, 4);
        await destination.WriteAsync(frame, stop);
    }

    public void Dispose()
    {
        stream.Dispose();
        CryptographicOperations.ZeroMemory(key);
    }
}
