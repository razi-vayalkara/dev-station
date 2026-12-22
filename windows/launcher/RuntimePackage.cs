using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace DevStation.Launcher;

internal sealed record RuntimePackage(string Root, string Node, string Daemon, string Web, string Asset, JsonElement Build)
{
    internal const string NodeVersion = "22.23.5";
    internal const string NodeSha256 = "247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a";
    private const string SqliteBinding = "node_modules/better-sqlite3/build/Release/better_sqlite3.node";
    private const string SqliteSha256 = "b936c55e4d59433fce3e84b6e98ccdc8af0e7eb9243d0c12f1570045da972b9f";
    internal const string SdkVersion = "10.0.404";
    internal const string RuntimeVersion = "10.0.15";

    internal static RuntimePackage Verify(string root)
    {
        try
        {
            SafePaths.Verify(root, directory: true);
            foreach (string name in new[] { ".env", ".env.local", ".env.production", ".env.production.local" })
            {
                try
                {
                    _ = File.GetAttributes(Path.Combine(root, name));
                    throw new InvalidDataException();
                }
                catch (FileNotFoundException) { }
            }
            using var document = ReadJson(Path.Combine(root, "runtime-manifest.json"), 16 * 1024 * 1024);
            var manifest = document.RootElement;
            var entries = manifest.GetProperty("entryPoints");
            var build = manifest.GetProperty("build");
            var launcher = manifest.GetProperty("launcher");
            const string node = "node/node.exe", daemon = "dist/daemon/src/index.js", web = "scripts/web-server.mjs";
            if (manifest.GetProperty("formatVersion").GetInt32() != 3 || manifest.GetProperty("sqliteSchema").GetInt32() != 2 ||
                entries.GetProperty("launcher").GetString() != "DevStation.exe" ||
                entries.GetProperty("node").GetString() != node ||
                !Entry(entries.GetProperty("daemon"), daemon, "{entry}") ||
                !Entry(entries.GetProperty("web"), web, "--experimental-transform-types", "{entry}", "start") ||
                build.GetProperty("platform").GetString() != "win32" ||
                build.GetProperty("architecture").GetString() != "x64" ||
                build.GetProperty("nodeVersion").GetString() != NodeVersion ||
                launcher.GetProperty("sdkVersion").GetString() != SdkVersion ||
                launcher.GetProperty("runtimeVersion").GetString() != RuntimeVersion ||
                launcher.GetProperty("rid").GetString() != "win-x64")
                throw new InvalidDataException();

            var inventory = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
            string? asset = null;
            foreach (var file in manifest.GetProperty("files").EnumerateArray())
            {
                string relative = file.GetProperty("path").GetString() ?? throw new InvalidDataException();
                if (relative.Split('/').Any(part => part is "" or "." or ".." ||
                    part.IndexOfAny(['\\', ':', '*', '?', '<', '>', '"', '|']) >= 0 ||
                    part.Any(char.IsControl) || part.EndsWith('.') || part.EndsWith(' ')) ||
                    !inventory.TryAdd(relative, file))
                    throw new InvalidDataException();
                if (asset is null && relative.StartsWith(".next/static/", StringComparison.Ordinal) &&
                    relative.EndsWith(".js", StringComparison.Ordinal)) asset = relative;
            }
            if (asset is null) throw new InvalidDataException();
            string[] helpers = ["JobSupervisor", "TerminalSupervisor", "PortManager", "FolderPicker"];
            string[] executableFiles = ["DevStation.exe", node, ..helpers.Select(name => $"dist/daemon/windows/DevStation.{name}.exe"), SqliteBinding];
            string[] sources =
            [
                daemon, web, "scripts/web-http-listener.mjs", "build-info.json", "package.json",
                ".next/BUILD_ID", ".next/required-server-files.json", ".next/server/app-paths-manifest.json",
                "next.config.ts", asset, "lib/launcher/runtime-control.ts", "lib/launcher/web-control-http.ts",
                "dist/lib/launcher/runtime-control.js", "dotnet/LICENSE.TXT", "dotnet/THIRD-PARTY-NOTICES.TXT",
                "node_modules/next/package.json", "node_modules/pg/package.json",
                "dist/generated/sqlite/client.js", "dist/lib/persistence/application-database.js",
                "dist/lib/persistence/sqlite-runtime.mjs",
                "prisma/sqlite/migrations/20261211120000_foundation/migration.sql", "prisma/sqlite/migrations/20261222120000_workspace_import/migration.sql",
            ];
            foreach (string relative in executableFiles.Concat(sources))
            {
                var file = inventory[relative];
                if (file.GetProperty("path").GetString() != relative) throw new InvalidDataException();
                string fullPath = Path.Combine(root, relative.Replace('/', '\\'));
                SafePaths.Verify(fullPath);
                using var stream = File.OpenRead(fullPath);
                if (stream.Length != file.GetProperty("size").GetInt64()) throw new InvalidDataException();
                string digest = Convert.ToHexStringLower(SHA256.HashData(stream));
                if (digest != file.GetProperty("sha256").GetString() || (relative == node && digest != NodeSha256) ||
                    (relative == SqliteBinding && digest != SqliteSha256))
                    throw new InvalidDataException();
                if (executableFiles.Contains(relative))
                {
                    using var reader = new BinaryReader(stream);
                    stream.Position = 0;
                    if (reader.ReadUInt16() != 0x5A4D) throw new InvalidDataException();
                    stream.Position = 0x3C;
                    stream.Position = reader.ReadUInt32();
                    if (reader.ReadUInt32() != 0x4550 || reader.ReadUInt16() != 0x8664) throw new InvalidDataException();
                    stream.Position += 18;
                    if (reader.ReadUInt16() != 0x20B) throw new InvalidDataException();
                }
            }
            using var onDiskBuild = ReadJson(Path.Combine(root, "build-info.json"), 32 * 1024);
            if (!JsonElement.DeepEquals(build, onDiskBuild.RootElement)) throw new InvalidDataException();
            string executable = Path.Combine(root, "DevStation.exe");
            if (!string.Equals(Environment.ProcessPath, executable, StringComparison.OrdinalIgnoreCase) ||
                FileVersionInfo.GetVersionInfo(executable).ProductVersion != build.GetProperty("version").GetString())
                throw new InvalidDataException();

            return new RuntimePackage(root, Path.Combine(root, node.Replace('/', '\\')),
                Path.Combine(root, daemon.Replace('/', '\\')), Path.Combine(root, web.Replace('/', '\\')),
                "/_next/" + asset[".next/".Length..], build.Clone());
        }
        catch (Exception error) when (error is IOException or InvalidDataException or InvalidOperationException or UnauthorizedAccessException or
            JsonException or ArgumentException or KeyNotFoundException or FormatException)
        {
            throw new LauncherException("INVALID_RUNTIME", "DevStation could not verify this Windows runtime package. Repair the installation.");
        }
    }

    internal bool MatchesBuild(JsonElement actual)
    {
        if (actual.ValueKind != JsonValueKind.Object) return false;
        foreach (string name in new[] { "version", "sourceCommit", "dirty", "builtAt" })
        {
            if (!actual.TryGetProperty(name, out var property) || !JsonElement.DeepEquals(Build.GetProperty(name), property))
                return false;
        }
        return true;
    }

    private static bool Entry(JsonElement entry, string path, params string[] arguments) =>
        entry.GetProperty("path").GetString() == path &&
        entry.GetProperty("args").EnumerateArray().Select(arg => arg.GetString()).SequenceEqual(arguments);

    private static JsonDocument ReadJson(string path, int maximum)
    {
        SafePaths.Verify(path);
        return JsonDocument.Parse(SafePaths.ReadBounded(path, maximum));
    }
}
