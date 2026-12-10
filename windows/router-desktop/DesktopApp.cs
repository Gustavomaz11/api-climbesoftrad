using System;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Principal;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: AssemblyTitle("ClimbeSoftRad Envio DICOM")]
[assembly: AssemblyCompany("ClimbeSoftRad")]
[assembly: AssemblyVersion("1.0.2.0")]
[assembly: AssemblyFileVersion("1.0.2.0")]
[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]

namespace ClimbeSoftRad.Desktop
{
    internal static class Program
    {
        [STAThread] private static void Main(string[] args)
        {
            if (args.SequenceEqual(new[] { "--consultar-falhas" }))
            {
                try {
                    var binding = Binding.Load();
                    if (binding == null || !String.Equals(binding.ApiUrl,
                        System.Configuration.ConfigurationManager.AppSettings["ApiUrl"], StringComparison.OrdinalIgnoreCase)) {
                        Console.Error.WriteLine("ORIGEM_NAO_CONFIGURADA"); Environment.ExitCode = 1; return;
                    }
                    using (var agent = new AgentRunner(binding.AgentConfiguration(), true)) Environment.ExitCode = agent.PrintDiagnostic();
                } catch { Console.Error.WriteLine("DIAGNOSTICO_INDISPONIVEL"); Environment.ExitCode = 1; }
                return;
            }
            var suffix = WindowsIdentity.GetCurrent().User.Value;
            var trayStart = args.Contains("--bandeja");
            bool first;
            using (var mutex = new Mutex(true, @"Global\ClimbeSoftRadEnvioDICOM-" + suffix, out first))
            using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, @"Global\ClimbeSoftRadMostrarEnvio-" + suffix))
            {
                if (!first) { if (!trayStart) show.Set(); return; }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                try { using (var form = new MonitorForm(trayStart, show)) Application.Run(form); }
                catch (Exception e) { MessageBox.Show(e.Message, "Envio DICOM", MessageBoxButtons.OK, MessageBoxIcon.Error); }
            }
        }
    }

    internal sealed class MonitorForm : Form
    {
        private readonly Label unit = new Label(), folder = new Label(), state = new Label(), counts = new Label();
        private readonly Button change = new Button { Text = "Alterar pasta", AutoSize = true };
        private readonly Button retry = new Button { Text = "Tentar novamente", AutoSize = true };
        private readonly Button reprocess = new Button { Text = "Reprocessar na API…", AutoSize = true, Visible = false };
        private Guid[] reprocessIds = new Guid[0];
        private readonly NotifyIcon tray = new NotifyIcon();
        private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 2000 };
        private AgentRunner runner;
        private Binding binding;
        private DateTime nextStart;
        private bool exiting;

        private class Status
        {
            public bool online { get; set; }
            public long pending { get; set; }
            public long failed { get; set; }
            public long delivered { get; set; }
            public string errorCode { get; set; }
            public FailureGroup[] failureGroups { get; set; }
            public Guid[] reprocessIds { get; set; }
        }
        private class FailureGroup { public string code { get; set; } public long total { get; set; } }

        private static string FailureText(string code)
        {
            switch (code)
            {
                case "CLOUD_REVIEW_REQUIRED": return "Consultando o resultado da validação na API.";
                case "CLOUD_QUARANTINED_VALIDATION": return "Em quarentena. A validação ou a publicação falhou no servidor. Após a correção, use Reprocessar na API.";
                case "CLOUD_QUARANTINED_INTAKE": return "Em quarentena. Confira a ingestão e a autorização da origem no servidor antes de reprocessar.";
                case "CLOUD_REJECTED_FORMAT": return "Rejeitado pela API. Confira o formato e exporte uma cópia DICOM válida.";
                case "CLOUD_REJECTED_INTEGRITY": return "Rejeitado por divergência de tamanho ou integridade. Confira a exportação original.";
                case "CLOUD_SESSION_UNAVAILABLE": return "A sessão do arquivo deixou de estar disponível na API. Contate a TI.";
            }
            if (code != null && code.StartsWith("CLOUD_QUARANTINED", StringComparison.Ordinal))
                return "Em quarentena. A equipe responsável precisa conferir o arquivo no sistema.";
            if (code != null && code.StartsWith("CLOUD_REJECTED", StringComparison.Ordinal))
                return "Arquivo rejeitado pela API. Confira o motivo com a equipe responsável.";
            return "Falha de envio" + (String.IsNullOrEmpty(code) ? "." : " (" + code + ").");
        }

        internal MonitorForm(bool trayStart, EventWaitHandle show)
        {
            binding = Binding.Load();
            Text = "ClimbeSoftRad · Envio DICOM";
            Icon = SystemIcons.Application;
            Font = new Font("Segoe UI", 10);
            AutoScaleMode = AutoScaleMode.Dpi;
            ClientSize = new Size(640, 320);
            MinimumSize = new Size(520, 330);
            StartPosition = FormStartPosition.CenterScreen;
            var layout = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(22), AutoScroll = true,
                ColumnCount = 1, RowCount = 6 };
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            unit.Font = new Font(Font.FontFamily, 16, FontStyle.Bold);
            foreach (var label in new[] { unit, folder, state, counts })
            {
                label.AutoSize = true;
                label.Dock = DockStyle.Fill;
                label.Margin = new Padding(0, 5, 0, 7);
                layout.Controls.Add(label);
            }
            var buttons = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true };
            buttons.Controls.Add(change);
            buttons.Controls.Add(retry);
            buttons.Controls.Add(reprocess);
            layout.Controls.Add(buttons);
            Controls.Add(layout);
            change.Click += delegate { ChangeFolder(); };
            retry.Click += delegate { RefreshQueue(); };
            reprocess.Click += delegate {
                using (var dialog = new ReprocessForm(binding, reprocessIds)) dialog.ShowDialog(this);
                RefreshQueue();
            };
            var menu = new ContextMenuStrip();
            menu.Items.Add("Abrir monitor", null, delegate { Reveal(); });
            menu.Items.Add("Sair", null, delegate { exiting = true; Close(); });
            tray.Icon = Icon;
            tray.Text = "ClimbeSoftRad · Envio DICOM";
            tray.ContextMenuStrip = menu;
            tray.DoubleClick += delegate { Reveal(); };
            timer.Tick += delegate {
                if (show.WaitOne(0)) Reveal();
                if ((runner == null || !runner.IsRunning) && DateTime.UtcNow >= nextStart) Launch();
                RefreshStatus();
            };
            Shown += async delegate {
                if (binding == null)
                {
                    if (trayStart) { exiting = true; Close(); return; }
                    using (var wizard = new SetupForm())
                    {
                        var result = wizard.ShowDialog(this);
                        binding = wizard.Result;
                        if (result == DialogResult.OK) StartMonitoring();
                        await wizard.EndSession();
                        if (result != DialogResult.OK) { exiting = true; Close(); }
                    }
                }
                else { StartMonitoring(); if (trayStart) Hide(); }
            };
            FormClosing += delegate(object sender, FormClosingEventArgs e) {
                if (binding != null && !exiting && e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); }
            };
        }

        private void StartMonitoring()
        {
            unit.Text = binding.UnitName + " · " + binding.CompanyName;
            folder.Text = "Pasta monitorada\r\n" + binding.Folder;
            tray.Visible = true;
            Launch();
            timer.Start();
        }
        private void Reveal() { Show(); WindowState = FormWindowState.Normal; Activate(); }
        private void RefreshQueue()
        {
            try { File.WriteAllText(Path.Combine(binding.QueueDirectory, "retry.request"), ""); }
            catch (IOException) { state.Text = "Não foi possível solicitar a atualização da fila."; }
            catch (UnauthorizedAccessException) { state.Text = "O Windows recusou o acesso à fila."; }
        }
        private void Launch()
        {
            if (runner != null) { runner.Dispose(); runner = null; }
            nextStart = DateTime.UtcNow.AddSeconds(15);
            try
            {
                runner = new AgentRunner(binding.AgentConfiguration());
                state.Text = "Iniciando o monitoramento…";
            }
            catch (Exception e) { state.Text = "Não foi possível iniciar o monitor. " + e.Message; }
        }
        private void RefreshStatus()
        {
            if (runner == null || !runner.IsRunning) return;
            var path = Path.Combine(binding.QueueDirectory, "status.json");
            try
            {
                if (!File.Exists(path)) return;
                Status snapshot;
                using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var reader = new StreamReader(stream))
                    snapshot = new JavaScriptSerializer().Deserialize<Status>(reader.ReadToEnd());
                counts.Text = String.Format("{0} pendentes     {1} recebidos pelo hospital     {2} com falha", snapshot.pending, snapshot.delivered, snapshot.failed);
                reprocessIds = snapshot.reprocessIds ?? new Guid[0];
                reprocess.Visible = snapshot.online && reprocessIds.Length > 0;
                if (!snapshot.online || File.GetLastWriteTimeUtc(path) < DateTime.UtcNow.AddSeconds(-45))
                    state.Text = snapshot.errorCode == "AGENT_CREDENTIAL_REVOKED" ? "A API recusou a credencial desta origem DICOM." : "Aguardando conexão com a API. A fila está salva.";
                else if (snapshot.errorCode == "SOURCE_UNAVAILABLE") state.Text = "Aguardando acesso à pasta ou espaço para copiar os arquivos.";
                else if (snapshot.failed > 0) state.Text = snapshot.failureGroups == null || snapshot.failureGroups.Length == 0
                    ? "Consultando a situação dos arquivos na API…"
                    : String.Join(Environment.NewLine, snapshot.failureGroups.Select(g => g.total + " · " + FailureText(g.code)));
                else state.Text = snapshot.pending > 0 ? "Enviando arquivos ou aguardando validação do hospital…" : "Monitorando · aguardando novos arquivos DICOM.";
            }
            catch (IOException) {} // The next refresh reads the newly replaced snapshot.
            catch (InvalidOperationException) {} catch (ArgumentException) {}
        }
        private void ChangeFolder()
        {
            using (var picker = new FolderBrowserDialog { SelectedPath = binding.Folder, Description = "Nova pasta DICOM de " + binding.UnitName })
            {
                if (picker.ShowDialog(this) != DialogResult.OK) return;
                var previous = binding.Folder;
                try
                {
                    binding.Folder = RouterFiles.CheckFolder(picker.SelectedPath, Binding.VendorRoot);
                    binding.Save();
                }
                catch (Exception e) { binding.Folder = previous; MessageBox.Show(this, e.Message, "Pasta monitorada"); return; }
                folder.Text = "Pasta monitorada\r\n" + binding.Folder;
                Launch();
            }
        }
        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                timer.Dispose();
                tray.Visible = false;
                tray.Dispose();
                if (runner != null) { runner.Dispose(); runner = null; }
            }
            base.Dispose(disposing);
        }
    }
}
