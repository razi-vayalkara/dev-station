#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <algorithm>
#include <charconv>
#include <cwchar>
#include <memory>
#include <string>

namespace {
struct Close {
    void operator()(void* handle) const noexcept {
        if (handle && handle != INVALID_HANDLE_VALUE) CloseHandle(handle);
    }
};
using Handle = std::unique_ptr<void, Close>;

Handle Inheritable(HANDLE source) {
    HANDLE copy = nullptr;
    if (GetFileType(source) != FILE_TYPE_PIPE ||
        !DuplicateHandle(GetCurrentProcess(), source, GetCurrentProcess(), &copy, 0, TRUE, DUPLICATE_SAME_ACCESS))
        return {};
    return Handle(copy);
}

struct DeleteAttributes {
    void operator()(LPPROC_THREAD_ATTRIBUTE_LIST list) const noexcept {
        if (list) DeleteProcThreadAttributeList(list);
    }
};

using ProgressCallback = BOOL (WINAPI*)(DWORD, DWORD);

bool ParseProgress(const std::string& line, DWORD& phase, DWORD& percent) {
    const char* begin = line.data();
    const char* end = begin + line.size() - 1; // Exclude LF.
    const auto stage = std::from_chars(begin + 1, end, phase);
    if (stage.ec != std::errc{} || stage.ptr == end || *stage.ptr != ':' || phase < 1 || phase > 6) return false;
    const auto value = std::from_chars(stage.ptr + 1, end, percent);
    return value.ec == std::errc{} && value.ptr == end && percent <= 100;
}
}

// The caller verifies the staged helper and supplies the child ends of two
// private pipes. Ownership of the returned process handle passes to the caller.
static DWORD StartDevStationSetup(
    const wchar_t* helper, HANDLE input, HANDLE output, bool package, HANDLE* child) noexcept {
    if (!helper || !child) return ERROR_INVALID_PARAMETER;
    *child = nullptr;
    try {
        const std::wstring path(helper);
        if (path.size() < 4 || path[1] != L':' || path[2] != L'\\' ||
            path.find(L'"') != std::wstring::npos ||
            path.substr(path.find_last_of(L'\\') + 1) != L"DevStation.Setup.exe")
            return ERROR_INVALID_NAME;
        auto read = Inheritable(input);
        auto write = Inheritable(output);
        if (!read || !write) return ERROR_INVALID_HANDLE;
        SECURITY_ATTRIBUTES security{ sizeof(security), nullptr, TRUE };
        Handle discard(CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
            &security, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
        if (discard.get() == INVALID_HANDLE_VALUE) return GetLastError();

        SIZE_T bytes = 0;
        InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes);
        if (!bytes) return GetLastError();
        auto buffer = std::make_unique<BYTE[]>(bytes);
        auto list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(buffer.get());
        if (!InitializeProcThreadAttributeList(list, 1, 0, &bytes)) return GetLastError();
        std::unique_ptr<_PROC_THREAD_ATTRIBUTE_LIST, DeleteAttributes> attributes(list);
        HANDLE allowed[] = { read.get(), write.get(), discard.get() };
        if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                allowed, sizeof(allowed), nullptr, nullptr)) return GetLastError();

        wchar_t windows[MAX_PATH] = {};
        const UINT length = GetWindowsDirectoryW(windows, MAX_PATH);
        if (length < 3 || length >= MAX_PATH) return ERROR_INVALID_NAME;
        std::wstring environment = L"SystemRoot=";
        environment += windows;
        environment += L'\0';
        environment += L"windir=";
        environment += windows;
        environment += L'\0';
        environment += L'\0';
        std::wstring command = L"\"" + path + L"\"";
        if (package) command += L" --package-progress";
        const auto directory = path.substr(0, path.find_last_of(L'\\'));
        STARTUPINFOEXW startup{};
        startup.StartupInfo.cb = sizeof(startup);
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = allowed[0];
        startup.StartupInfo.hStdOutput = allowed[1];
        startup.StartupInfo.hStdError = allowed[2];
        startup.lpAttributeList = list;
        PROCESS_INFORMATION process{};
        if (!CreateProcessW(path.c_str(), command.data(), nullptr, nullptr, TRUE,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                environment.data(), directory.c_str(), &startup.StartupInfo, &process))
            return GetLastError();
        CloseHandle(process.hThread);
        *child = process.hProcess;
        return ERROR_SUCCESS;
    } catch (...) {
        return ERROR_NOT_ENOUGH_MEMORY;
    }
}

// Keep request and response in memory. Only the designated endpoints cross
// CreateProcess, and closing setup ends any in-flight helper and its children.
extern "C" __declspec(dllexport) DWORD WINAPI ExchangeDevStationSetup(
    const wchar_t* helper, const wchar_t* request, wchar_t* result, DWORD capacity,
    ProgressCallback progress, BOOL cancellable) noexcept {
    if (!helper || !request || !result || capacity < 2 || capacity > 65536) return ERROR_INVALID_PARAMETER;
    result[0] = L'\0';
    try {
        const size_t size = wcsnlen_s(request, 32769);
        if (!size || size > 32768) return ERROR_INVALID_PARAMETER;
        const int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, request,
            static_cast<int>(size), nullptr, 0, nullptr, nullptr);
        if (bytes <= 0 || bytes >= 65536) return ERROR_INVALID_DATA;
        auto utf8 = std::make_unique<char[]>(static_cast<size_t>(bytes) + 1);
        struct Clear {
            char* buffer;
            size_t size;
            ~Clear() { SecureZeroMemory(buffer, size); }
        } clear{ utf8.get(), static_cast<size_t>(bytes) + 1 };
        if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, request, static_cast<int>(size),
                utf8.get(), bytes, nullptr, nullptr)) return ERROR_INVALID_DATA;
        utf8[bytes] = '\n';

        HANDLE inReadRaw{}, inWriteRaw{}, outReadRaw{}, outWriteRaw{};
        if (!CreatePipe(&inReadRaw, &inWriteRaw, nullptr, 65536)) return GetLastError();
        Handle inRead(inReadRaw), inWrite(inWriteRaw);
        if (!CreatePipe(&outReadRaw, &outWriteRaw, nullptr, 65536)) return GetLastError();
        Handle outRead(outReadRaw), outWrite(outWriteRaw);
        Handle job(CreateJobObjectW(nullptr, nullptr));
        if (!job) return GetLastError();
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
            return GetLastError();
        HANDLE childRaw{};
        const DWORD error = StartDevStationSetup(helper, inRead.get(), outWrite.get(), progress != nullptr, &childRaw);
        if (error != ERROR_SUCCESS) return error;
        Handle child(childRaw);
        if (!AssignProcessToJobObject(job.get(), child.get())) {
            const DWORD jobError = GetLastError();
            TerminateProcess(child.get(), 1);
            return jobError;
        }
        inRead.reset();
        outWrite.reset();
        DWORD written{};
        const DWORD length = static_cast<DWORD>(bytes) + 1;
        if (!WriteFile(inWrite.get(), utf8.get(), length, &written, nullptr) || written != length)
            return ERROR_WRITE_FAULT;
        SecureZeroMemory(utf8.get(), length);
        inWrite.reset();
        constexpr ULONGLONG idleLimit = 370000;
        // The helper gets 20 minutes for package work. Leave a bounded margin to return its status.
        const ULONGLONG deadline = GetTickCount64() + (progress ? 1210000 : idleLimit);
        ULONGLONG idleDeadline = GetTickCount64() + idleLimit;
        const DWORD wakeMask = cancellable ? QS_PAINT | QS_INPUT | QS_POSTMESSAGE : QS_PAINT | QS_TIMER;
        std::string line, response;
        bool pipeClosed = false;
        auto cancel = [&]() -> DWORD {
            job.reset();
            return WaitForSingleObject(child.get(), 5000) == WAIT_OBJECT_0 ? ERROR_CANCELLED : ERROR_TIMEOUT;
        };
        for (;;) {
            if (cancellable && progress && progress(0, 0)) return cancel();
            const ULONGLONG now = GetTickCount64();
            const ULONGLONG limit = (std::min)(deadline, idleDeadline);
            if (now >= limit) return ERROR_TIMEOUT;

            const DWORD exited = WaitForSingleObject(child.get(), 0);
            if (exited == WAIT_FAILED) return GetLastError();
            DWORD available = 0;
            if (!pipeClosed && !PeekNamedPipe(outRead.get(), nullptr, 0, nullptr, &available, nullptr)) {
                const DWORD pipeError = GetLastError();
                if (pipeError != ERROR_BROKEN_PIPE) return pipeError;
                pipeClosed = true;
            }
            if (available) {
                char buffer[4096];
                DWORD count = 0;
                if (!ReadFile(outRead.get(), buffer, (std::min)(available, static_cast<DWORD>(sizeof(buffer))), &count, nullptr))
                    return GetLastError();
                for (DWORD index = 0; index < count; ++index) {
                    if (!response.empty() || line.size() >= 65535) return ERROR_INVALID_DATA;
                    line += buffer[index];
                    if (buffer[index] != '\n') continue;
                    if (progress && line.front() == '@') {
                        DWORD phase = 0, percent = 0;
                        if (!ParseProgress(line, phase, percent)) return ERROR_INVALID_DATA;
                        idleDeadline = GetTickCount64() + idleLimit;
                        if (progress(phase, percent) && cancellable) return cancel();
                        line.clear();
                    } else {
                        response.swap(line);
                    }
                }
            } else if (exited == WAIT_OBJECT_0) {
                break;
            }

            const DWORD status = MsgWaitForMultipleObjects(1, &childRaw, FALSE,
                static_cast<DWORD>((std::min)(limit - now, ULONGLONG{100})), wakeMask);
            if (status == WAIT_FAILED) return GetLastError();
            MSG message{};
            for (int pumped = 0; pumped < 32 &&
                PeekMessageW(&message, nullptr, cancellable ? 0 : WM_PAINT, cancellable ? 0 : WM_PAINT, PM_REMOVE); ++pumped) {
                if (message.message == WM_QUIT) {
                    PostQuitMessage(static_cast<int>(message.wParam));
                    return ERROR_CANCELLED;
                }
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            if (!cancellable) {
                // Keep Inno's preparation marquee moving while the helper runs.
                for (int pumped = 0; pumped < 32 && PeekMessageW(&message, nullptr, WM_TIMER, WM_TIMER, PM_REMOVE); ++pumped) {
                    TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
            }
        }
        if (response.empty() || !line.empty()) return ERROR_INVALID_DATA;
        const int chars = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, response.data(), static_cast<int>(response.size() - 1),
            result, static_cast<int>(capacity - 1));
        if (!chars) return GetLastError();
        result[chars] = L'\0';
        return ERROR_SUCCESS;
    } catch (...) {
        return ERROR_NOT_ENOUGH_MEMORY;
    }
}
