using System.Text.RegularExpressions;

internal static class ReleaseVersion
{
    private static readonly Regex Format = new(
        @"\A(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})(?:-rc\.([1-9][0-9]{0,4}))?\z",
        RegexOptions.CultureInvariant);

    internal static Version Parse(string value)
    {
        Match match = Format.Match(value);
        if (!match.Success ||
            !ushort.TryParse(match.Groups[1].Value, out ushort major) ||
            !ushort.TryParse(match.Groups[2].Value, out ushort minor) ||
            !ushort.TryParse(match.Groups[3].Value, out ushort patch))
            throw new InvalidDataException("Invalid Windows release version.");

        ushort revision = ushort.MaxValue;
        if (match.Groups[4].Success &&
            (!ushort.TryParse(match.Groups[4].Value, out revision) || revision == ushort.MaxValue))
            throw new InvalidDataException("Invalid Windows release candidate number.");

        return new Version(major, minor, patch, revision);
    }
}
