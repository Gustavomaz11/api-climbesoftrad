using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace ClimbeSoftRad.Desktop
{
    // Closing the job also stops the uploader if the tray process is terminated by Windows.
    internal sealed class AgentRunner : IDisposable
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct BasicLimits
        {
            public long ProcessTime, JobTime;
            public uint Flags;
            public UIntPtr WorkingSetMin, WorkingSetMax;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct ExtendedLimits
        {
            public BasicLimits Basic;
            public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass, ref ExtendedLimits info, int length);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);

        private readonly SafeFileHandle job;
        private readonly Process process;
        internal bool IsRunning { get { return !process.HasExited; } }
        internal AgentRunner(string configuration, bool diagnostic = false)
        {
            var root = AppDomain.CurrentDomain.BaseDirectory;
            var start = new ProcessStartInfo(Path.Combine(root, "node.exe"),
                diagnostic ? "--use-system-ca agent/src/validation-status.mjs" : "--use-system-ca agent/src/service.mjs") {
                WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = diagnostic
            };
            start.EnvironmentVariables.Remove("NODE_OPTIONS");
            start.EnvironmentVariables.Remove("NODE_PATH");
            start.EnvironmentVariables["SOURAD_AGENT_CONFIG_STDIN"] = "1";
            job = CreateJobObject(IntPtr.Zero, null);
            try
            {
                var limits = new ExtendedLimits { Basic = new BasicLimits { Flags = 0x2000 } }; // KILL_ON_JOB_CLOSE
                if (job.IsInvalid || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)))
                    throw new Win32Exception();
                process = Process.Start(start);
                // The agent blocks on stdin until ownership is established. The token never appears on the command line.
                if (!AssignProcessToJobObject(job, process.Handle)) throw new Win32Exception();
                var bytes = Encoding.UTF8.GetBytes(configuration);
                using (var input = process.StandardInput.BaseStream) input.Write(bytes, 0, bytes.Length);
            }
            catch
            {
                if (process != null) { if (!process.HasExited) process.Kill(); process.Dispose(); }
                job.Dispose();
                throw;
            }
        }
        internal int PrintDiagnostic()
        {
            Console.Write(process.StandardOutput.ReadToEnd());
            process.WaitForExit();
            return process.ExitCode;
        }
        public void Dispose()
        {
            job.Dispose();
            process.WaitForExit();
            process.Dispose();
        }
    }
}
