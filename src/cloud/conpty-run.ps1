# Run a program attached to a Windows pseudo-console (ConPTY) so a CLI that insists on an interactive
# terminal (`claude --cloud "<prompt>"`) believes it has one, and capture everything it prints.
#
#   pwsh -NoProfile -File conpty-run.ps1 -OutFile <path> -ArgvFile <json> [-TimeoutSec 90] [-StopOnMatch <regex>] [-Send <text>]
#
# -ArgvFile is a JSON array ["program", "arg1", ...]: a file, because PowerShell would read an argument that starts
# with `-` as one of its own parameters and a prompt may contain anything.
#
# The child inherits this process's environment (so CLAUDE_CONFIG_DIR selects the account). Output is raw
# terminal bytes decoded as UTF-8, escape sequences included; the caller strips them. -StopOnMatch ends the
# run as soon as the output matches (the child is then killed), because an interactive CLI may stay open after
# it has done what we wanted. -Send writes text to the child's input once, -SendAfterSec (default 3) seconds after start (for a one-key prompt).
# -IdleSec ends the run, exit code 123, when the terminal has shown nothing new for that many seconds: the program is
# waiting for something (a dialog, a login), and the caller wants the screen and an answer instead of the full timeout.
# Exit code: the child's, 123 when idle, 124 on timeout, 125 when stopped by -StopOnMatch, 126 when the program cannot be
# supervised, 127 when the program is not found.
param(
  [Parameter(Mandatory)][string]$OutFile,
  [int]$TimeoutSec = 90,
  [string]$StopOnMatch = '',
  [string]$Send = '',
  [int]$SendAfterSec = 3,
  [int]$IdleSec = 0,
  [Parameter(Mandatory)][string]$ArgvFile
)
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 emits a JSON array from ConvertFrom-Json as one object; the parentheses unroll it there too.
$Cmd = @((Get-Content -Raw -LiteralPath $ArgvFile | ConvertFrom-Json) | ForEach-Object { [string]$_ })
if ($Cmd.Count -eq 0) { [Console]::Error.WriteLine('no program given'); exit 2 }

Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class ConPtyRun {
  [StructLayout(LayoutKind.Sequential)] struct COORD { public short X, Y; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO { public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out IntPtr r, out IntPtr w, IntPtr attrs, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern int CreatePseudoConsole(COORD size, IntPtr input, IntPtr output, uint flags, out IntPtr hpc);
  [DllImport("kernel32.dll")] static extern void ClosePseudoConsole(IntPtr hpc);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr retSize);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  // A job object that kills everything in it when its last handle closes. The child and its descendants are put in
  // one, so if this process is killed (a caller's timeout kills pwsh) nothing it started is left running.
  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_BASIC_LIMIT_INFORMATION { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong A, B, C, D, E, F; }
  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION { public JOBOBJECT_BASIC_LIMIT_INFORMATION Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, int len);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);

  public static int Run(string exe, string commandLine, string outFile, int timeoutSec, string stopRegex, string send, int sendAfter, int idleSec) {
    IntPtr inRead, inWrite, outRead, outWrite;
    CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0);
    CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0);
    IntPtr hpc;
    if (CreatePseudoConsole(new COORD { X = 200, Y = 50 }, inRead, outWrite, 0, out hpc) != 0) throw new Exception("CreatePseudoConsole failed");
    CloseHandle(inRead); CloseHandle(outWrite);

    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    var si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
    // Without this a child inherits this process's redirected stdio and sees a pipe, not the pseudo-console.
    si.StartupInfo.dwFlags = 0x100; si.StartupInfo.hStdInput = new IntPtr(-1); si.StartupInfo.hStdOutput = new IntPtr(-1); si.StartupInfo.hStdError = new IntPtr(-1);
    si.lpAttributeList = Marshal.AllocHGlobal(size);
    InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, ref size);
    UpdateProcThreadAttribute(si.lpAttributeList, 0, (IntPtr)0x20016, hpc, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero);
    PROCESS_INFORMATION pi;
    // Suspended, so it is inside the job before it can start anything of its own.
    if (!CreateProcessW(exe, commandLine, IntPtr.Zero, IntPtr.Zero, false, 0x80000 | 0x4, IntPtr.Zero, null, ref si, out pi)) return 127;
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    limits.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    int limitsSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr limitsPtr = Marshal.AllocHGlobal(limitsSize);
    Marshal.StructureToPtr(limits, limitsPtr, false);
    bool limited = SetInformationJobObject(job, 9, limitsPtr, limitsSize);
    Marshal.FreeHGlobal(limitsPtr);
    // Without the job the guarantee "killing this helper kills the program" is gone, so do not run it at all.
    if (!limited || !AssignProcessToJobObject(job, pi.hProcess)) {
      TerminateProcess(pi.hProcess, 1);
      Console.Error.WriteLine("could not place the program in a job object (error " + Marshal.GetLastWin32Error() + "); not running it unsupervised");
      return 126;
    }
    ResumeThread(pi.hThread);

    var text = new StringBuilder();
    var lockObj = new object();
    var reader = new Thread(() => {
      try {
        using (var fs = new FileStream(new SafeFileHandle(outRead, false), FileAccess.Read, 4096, false)) {
          var buf = new byte[4096]; int n;
          while ((n = fs.Read(buf, 0, buf.Length)) > 0) lock (lockObj) text.Append(Encoding.UTF8.GetString(buf, 0, n));
        }
      } catch { }
    });
    reader.IsBackground = true; reader.Start();

    var input = new FileStream(new SafeFileHandle(inWrite, false), FileAccess.Write, 1, false);
    var rx = string.IsNullOrEmpty(stopRegex) ? null : new System.Text.RegularExpressions.Regex(stopRegex);
    var start = DateTime.UtcNow; bool sent = false; int code = 124;
    int lastLen = 0; var lastChange = DateTime.UtcNow;
    while (true) {
      if (WaitForSingleObject(pi.hProcess, 200) == 0) { uint c; GetExitCodeProcess(pi.hProcess, out c); code = (int)c; break; }
      var age = (DateTime.UtcNow - start).TotalSeconds;
      if (!sent && !string.IsNullOrEmpty(send) && age > sendAfter) { var b = Encoding.UTF8.GetBytes(send); input.Write(b, 0, b.Length); input.Flush(); sent = true; }
      if (rx != null) { string snap; lock (lockObj) snap = StripAnsi(text.ToString()); if (rx.IsMatch(snap)) { code = 125; break; } }
      if (idleSec > 0) {
        int len; lock (lockObj) len = text.Length;
        if (len != lastLen) { lastLen = len; lastChange = DateTime.UtcNow; }
        else if ((DateTime.UtcNow - lastChange).TotalSeconds > idleSec) { code = 123; break; }
      }
      if (age > timeoutSec) { code = 124; break; }
    }
    if (code == 123 || code == 124 || code == 125) TerminateProcess(pi.hProcess, 1);
    TerminateJobObject(job, 1); // and anything the child started that is still running
    Thread.Sleep(300);
    ClosePseudoConsole(hpc);
    reader.Join(2000);
    string all; lock (lockObj) all = text.ToString();
    File.WriteAllText(outFile, all, new UTF8Encoding(false));
    return code;
  }

  static string StripAnsi(string s) { return System.Text.RegularExpressions.Regex.Replace(s, "\u001b\\[[0-9;?]*[ -/]*[@-~]|\u001b\\][^\u0007]*\u0007", ""); }
}
'@

# CRT-style quoting of one argument, so a prompt with spaces, quotes or newlines arrives as one argv entry.
function Quote([string]$a) {
  if ($a -ne '' -and $a -notmatch '[\s"]') { return $a }
  $s = [regex]::Replace($a, '(\\*)"', '$1$1\"')
  $s = [regex]::Replace($s, '(\\+)$', '$1$1')
  return '"' + $s + '"'
}

$prog = Get-Command $Cmd[0] -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $prog) { [Console]::Error.WriteLine("program not found: $($Cmd[0])"); exit 127 }
$line = (@($prog.Source) + $Cmd[1..($Cmd.Count - 1)] | ForEach-Object { Quote $_ }) -join ' '
if ($Cmd.Count -eq 1) { $line = Quote $prog.Source }
# Never through cmd.exe: cmd.exe re-reads & | < > ^ %VAR% ! and quotes in the arguments, so a prompt could run commands. The
# caller (runInPty in exec.ts) has already turned an npm .cmd shim into node plus its script. A .cmd or .bat that still
# arrives here is refused.
$exe = $prog.Source
if ($exe -match '\.(cmd|bat)$') {
  [Console]::Error.WriteLine("refusing to run $exe through cmd.exe: resolve it to its real program first")
  exit 126
}
exit ([ConPtyRun]::Run($exe, $line, $OutFile, $TimeoutSec, $StopOnMatch, $Send, $SendAfterSec, $IdleSec))
