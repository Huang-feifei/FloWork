// Inlined in the main bundle: no script to extract from asar and no interpolation of
// project paths or command text into PowerShell/C#. Windows 10+ supports JOB_LIST.
const source = String.raw`
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class FloWorkProjectJob {
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public short Show, ReservedSize;
        public IntPtr ReservedData, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfoEx { public StartupInfo Startup; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr Process, Thread; public uint Pid, Tid; }
    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes { public int Size; public IntPtr Descriptor; public int Inherit; }
    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public JobLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JobAccounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, Total, Active, Terminated;
    }

    [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits info, int size);
    [DllImport("kernel32", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out JobAccounting info, int size, IntPtr returnedSize);
    [DllImport("kernel32", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);
    [DllImport("kernel32")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFile(string path, uint access, uint share, ref SecurityAttributes attributes, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32")] static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32", SetLastError=true)] static extern bool DuplicateHandle(IntPtr from, IntPtr source, IntPtr to, out IntPtr handle, uint access, bool inherit, uint options);
    [DllImport("kernel32", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);

    static void Check(bool ok, string op) {
        if (ok) return;
        int error = Marshal.GetLastWin32Error();
        throw new Win32Exception(error, op + ": " + new Win32Exception(error).Message);
    }
    static void Close(IntPtr handle) {
        if (handle != IntPtr.Zero && handle != new IntPtr(-1)) CloseHandle(handle);
    }

    static ProcessInfo Spawn(IntPtr job, string command) {
        // CMD silently changes to the Windows directory for an UNC working directory.
        if (Directory.GetCurrentDirectory().StartsWith("\\\\")) throw new ArgumentException("CMD does not support a UNC working directory");
        string exe = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        string line = "\"" + exe + "\" /d /s /c \"" + command + "\"";
        if (line.Length > 8191) throw new ArgumentException("Command exceeds the Windows CMD length limit");
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
        Check(size != IntPtr.Zero, "InitializeProcThreadAttributeList (size)");
        IntPtr list = IntPtr.Zero, handles = IntPtr.Zero, jobs = IntPtr.Zero;
        IntPtr input = IntPtr.Zero, output = IntPtr.Zero;
        bool initialized = false;
        try {
            list = Marshal.AllocHGlobal(size);
            Check(InitializeProcThreadAttributeList(list, 2, 0, ref size), "InitializeProcThreadAttributeList");
            initialized = true;
            SecurityAttributes attributes = new SecurityAttributes { Size = Marshal.SizeOf(typeof(SecurityAttributes)), Inherit = 1 };
            input = CreateFile("NUL", 0x80000000, 3, ref attributes, 3, 0, IntPtr.Zero);
            Check(input != new IntPtr(-1), "Open NUL");
            IntPtr self = GetCurrentProcess();
            Check(DuplicateHandle(self, GetStdHandle(-12), self, out output, 0, true, 2), "Duplicate log handle"); // DUPLICATE_SAME_ACCESS
            handles = Marshal.AllocHGlobal(2 * IntPtr.Size);
            Marshal.WriteIntPtr(handles, 0, input);
            Marshal.WriteIntPtr(handles, IntPtr.Size, output);
            jobs = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobs, job);
            // The command inherits only NUL and the log pipe. Job assignment is atomic
            // with creation; even a supervisor crash cannot leave an unassigned process.
            Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x20002), handles, new IntPtr(2 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "HANDLE_LIST");
            Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x2000d), jobs, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "JOB_LIST");
            StartupInfoEx startup = new StartupInfoEx { Attributes = list };
            startup.Startup.Size = Marshal.SizeOf(typeof(StartupInfoEx));
            startup.Startup.Flags = 0x100; // STARTF_USESTDHANDLES
            startup.Startup.Input = input;
            startup.Startup.Output = startup.Startup.Error = output;
            ProcessInfo process;
            // CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED
            Check(CreateProcess(exe, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true, 0x08080004, IntPtr.Zero, null, ref startup, out process), "CreateProcess in Job");
            return process;
        } finally {
            if (initialized) DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(jobs);
            Marshal.FreeHGlobal(handles);
            Marshal.FreeHGlobal(list);
            Close(input);
            Close(output);
        }
    }

    static void EmptyJob(IntPtr job) {
        JobAccounting info;
        int size = Marshal.SizeOf(typeof(JobAccounting));
        Check(QueryInformationJobObject(job, 1, out info, size, IntPtr.Zero), "Query Job accounting");
        if (info.Active == 0) return;
        Check(TerminateJobObject(job, 1), "Terminate Job");
        for (int i = 0; i < 250; i++) {
            Check(QueryInformationJobObject(job, 1, out info, size, IntPtr.Zero), "Query Job accounting");
            if (info.Active == 0) return;
            Thread.Sleep(20);
        }
        throw new TimeoutException("Job still has active processes");
    }

    public static int Run(string command) {
        IntPtr job = IntPtr.Zero;
        ProcessInfo process = new ProcessInfo();
        string code = "-";
        bool stop = false, failed = false, confirmed = false;
        try {
            // EOF means stop, also delivered if the backend itself disappears.
            var watch = new Thread(delegate() {
                try { Console.OpenStandardInput().ReadByte(); }
                catch (IOException) { }
                finally { Volatile.Write(ref stop, true); }
            });
            watch.IsBackground = true;
            watch.Start();
            job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
            Check(job != IntPtr.Zero, "CreateJobObject");
            ExtendedLimits limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, no breakaway
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))), "Set KILL_ON_JOB_CLOSE");
            process = Spawn(job, command);
            if (!Volatile.Read(ref stop)) {
                Check(ResumeThread(process.Thread) != uint.MaxValue, "ResumeThread");
                Console.WriteLine("ready " + process.Pid);
                while (!Volatile.Read(ref stop)) {
                    uint wait = WaitForSingleObject(process.Process, 50);
                    if (wait == 258) continue; // WAIT_TIMEOUT
                    Check(wait == 0, "Wait for CMD");
                    uint result;
                    Check(GetExitCodeProcess(process.Process, out result), "Get CMD exit code");
                    code = result.ToString();
                    break;
                }
            }
        } catch (Exception error) {
            failed = true;
            Console.Error.WriteLine(error.Message);
        } finally {
            try {
                if (process.Process != IntPtr.Zero) EmptyJob(job);
                confirmed = true;
            } catch (Exception error) {
                failed = true;
                Console.Error.WriteLine(error.Message);
            } finally {
                Close(job); // fallback even if termination/accounting failed
                Close(process.Thread);
                Close(process.Process);
            }
        }
        if (confirmed) Console.WriteLine("exited " + code);
        return failed ? 1 : 0;
    }
}
`;

export const projectServiceWindowsScript = Buffer.from(`
$ErrorActionPreference = 'Stop'
try {
    Add-Type -TypeDefinition @'
${source}
'@
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    [Console]::WriteLine('exited -')
    exit 1
}
$command = $env:FLOWORK_PROJECT_SERVICE_COMMAND
[Environment]::SetEnvironmentVariable('FLOWORK_PROJECT_SERVICE_COMMAND', $null)
exit [FloWorkProjectJob]::Run($command)
`, "utf16le").toString("base64");
