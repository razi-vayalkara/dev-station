using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace DevStation.Launcher;

internal static partial class SetupHost
{
    private const int TimeoutSeconds = 360;
    private const int PackageTimeoutSeconds = 1200;
    private static Stream? packageProgress;

    // A helper process handles exactly one request. Only the wizard opts into progress frames.
    private static void ReportPackageProgress(int phase, int percent = 0)
    {
        packageProgress?.Write(System.Text.Encoding.ASCII.GetBytes(FormattableString.Invariant($"@{phase}:{percent}\n")));
    }

    private static async Task<int> Main(string[] args)
    {
        bool launcherFixture = args.Length == 2 && args[0] == "--test-launcher-config" && Guid.TryParseExact(args[1], "N", out _);
        bool fixture = args.Length == 2 && args[0] == "--test-config" && Guid.TryParseExact(args[1], "N", out _);
        bool wizardPackage = args is ["--package-progress"];
        if ((args.Length != 0 && !launcherFixture && !fixture && !wizardPackage) || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        var sid = WindowsIdentity.GetCurrent().User ?? throw new InvalidOperationException();
        string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            launcherFixture ? "DevStation.Test." + args[1].ToLowerInvariant() : fixture ? "DevStation.StageC." + args[1].ToLowerInvariant() : "DevStation");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(TimeoutSeconds));
        using var output = Console.OpenStandardOutput();
        var pipe = new JsonPipe(new BufferedStream(Console.OpenStandardInput()), output, deadline.Token);
        bool lifecycleFixture = false;
        try
        {
            using var frame = await pipe.ReadAsync();
            var request = frame.RootElement;
            if (request.TryGetProperty("fixture", out var fixtureField))
            {
                string operation = StrictJson.Text(request, "operation", 24);
                if (fixture || (!operation.StartsWith("install-", StringComparison.Ordinal) && !operation.StartsWith("maint-", StringComparison.Ordinal)) ||
                    !Guid.TryParseExact(fixtureField.GetString(), "N", out var id)) throw new InvalidDataException();
                root = Path.Combine(Path.GetDirectoryName(root)!, "DevStation.StageD." + id.ToString("N"));
                lifecycleFixture = true;
                request = JsonSerializer.SerializeToElement(request.EnumerateObject().Where(p => p.Name != "fixture")
                    .ToDictionary(p => p.Name, p => p.Value));
            }
            bool packageOperation = !launcherFixture && StrictJson.Text(request, "operation", 24) is
                "install-preview" or "install-legacy-preview" or "install-configure" or "install-legacy-configure" or
                "install-publish" or "install-abandon" or "maint-replace" or "maint-publish" or "maint-detect";
            if (packageOperation) deadline.CancelAfter(TimeSpan.FromSeconds(PackageTimeoutSeconds));
            if (wizardPackage)
            {
                if (!packageOperation) throw new SetupFailure("INVALID_OPERATION");
                packageProgress = output;
            }
            var store = new ConfigurationStore(root, sid);
            var result = launcherFixture
                ? await ProvisionLauncherFixtureAsync(request, store, Guid.ParseExact(args[1], "N"), deadline.Token)
                : await Run(request, store, sid.Value, deadline.Token);
            await pipe.SendAsync(result);
            return 0;
        }
        catch (Exception error)
        {
            string code = error switch
            {
                SetupFailure known => known.Code,
                RuntimePlacementFailure => "RUNTIME_PLACEMENT_FAILED",
                LauncherException launcher => launcher.Code,
                OperationCanceledException => "SETUP_TIMEOUT",
                UnauthorizedAccessException => "UNSAFE_CONFIG_PATH",
                System.ComponentModel.Win32Exception x when x.NativeErrorCode is 32 or 33 => "CONFIGURATION_BUSY",
                _ => "INVALID_CONFIGURATION",
            };
            // Timeout can cancel the protocol as well, so use a short independent response.
            try
            {
                using var budget = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                await new JsonPipe(Stream.Null, Console.OpenStandardOutput(), budget.Token)
                    .SendAsync(lifecycleFixture ? new { ok = false, code, errorType = error.GetType().Name, errorNumber = error is RuntimePlacementFailure placement ? placement.NativeError : error.HResult } :
                        (object)new { ok = false, code });
            }
            catch (Exception) { }
            return 1;
        }
    }

    private static async Task<object> Run(JsonElement request, ConfigurationStore store, string sid, CancellationToken stop)
    {
        string operation = StrictJson.Text(request, "operation", 24);
        if (operation is "maint-backup-key" or "maint-check-key") return BackupKey(operation, request, store);
        if (operation.StartsWith("maint-sqlite-", StringComparison.Ordinal))
            return await SqliteMaintenanceAsync(operation, request, store, stop);
        if (operation.StartsWith("maint-", StringComparison.Ordinal)) return await MaintainAsync(operation, request, store, stop);
        if (operation.StartsWith("install-", StringComparison.Ordinal))
            return await InstallAsync(operation, request, store, sid, stop);
        throw new SetupFailure("INVALID_OPERATION");
    }

    private static bool Below(string path, string root) =>
        path.StartsWith(Path.TrimEndingDirectorySeparator(root) + "\\", StringComparison.OrdinalIgnoreCase);
    private static string Digest(JsonElement value, string name)
    {
        string digest = StrictJson.Text(value, name, 64);
        if (!Regex.IsMatch(digest, @"\A[0-9a-f]{64}\z")) throw new InvalidDataException();
        return digest;
    }
    private static string Canonical(JsonElement value, string name)
    {
        string path = StrictJson.Text(value, name, 1024);
        if (SafePaths.Canonical(path) != path) throw new SetupFailure("UNSAFE_CONFIG_PATH");
        return path;
    }
    private static string SecretText(JsonElement value, string name, int max)
    {
        string? text = value.GetProperty(name).GetString();
        if (text is null || text.Length == 0 || text.Length > max || text.Contains('\0')) throw new InvalidDataException();
        return text;
    }
    private static string Token() => Key().TrimEnd('=').Replace('+', '-').Replace('/', '_');
    private static string Key()
    {
        byte[] bytes = RandomNumberGenerator.GetBytes(32);
        try { return Convert.ToBase64String(bytes); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }
    private static TcpListener Listen(int preferred)
    {
        var listener = new TcpListener(IPAddress.Loopback, preferred) { ExclusiveAddressUse = true };
        try { listener.Start(); }
        catch (SocketException)
        {
            listener.Stop();
            listener = new TcpListener(IPAddress.Loopback, 0) { ExclusiveAddressUse = true };
            listener.Start();
        }
        return listener;
    }
}
