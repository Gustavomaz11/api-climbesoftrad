using System;
using System.Drawing;
using System.IO;
using System.Net.Http;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace ClimbeSoftRad.Desktop
{
    internal sealed class SetupForm : Form
    {
        private readonly ManagementApi api;
        private readonly TableLayoutPanel fields = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, AutoSize = true };
        private readonly Label heading = new Label { AutoSize = true };
        private readonly Label message = new Label { AutoSize = true, ForeColor = Color.FromArgb(141, 50, 38), MaximumSize = new Size(545, 0) };
        private readonly TextBox user = new TextBox { MaxLength = 254 };
        private readonly TextBox password = new TextBox { UseSystemPasswordChar = true, MaxLength = 128 };
        private readonly ComboBox units = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList };
        private readonly TextBox folder = new TextBox { ReadOnly = true };
        private readonly Button browse = new Button { Text = "Escolher pasta…", AutoSize = true };
        private readonly Button next = new Button { Text = "Consultar unidades", AutoSize = true, Padding = new Padding(8, 3, 8, 3) };
        private readonly Button back = new Button { Text = "Trocar conta", AutoSize = true };
        private bool choosing, busy;
        internal Binding Result { get; private set; }

        internal SetupForm() : this(new ManagementApi()) {}

        internal SetupForm(ManagementApi api)
        {
            this.api = api;
            Text = "Configurar envio DICOM";
            Font = new Font("Segoe UI", 10);
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoSize = true;
            AutoSizeMode = AutoSizeMode.GrowAndShrink;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen;
            MinimizeBox = MaximizeBox = false;
            Padding = new Padding(22);
            heading.Font = new Font(Font.FontFamily, 16, FontStyle.Bold);
            fields.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 540));
            Controls.Add(fields);
            DisplayPage();
            browse.Click += delegate {
                using (var dialog = new FolderBrowserDialog { Description = "Pasta de entrada DICOM da unidade selecionada", SelectedPath = folder.Text })
                    if (dialog.ShowDialog(this) == DialogResult.OK) folder.Text = dialog.SelectedPath;
            };
            units.SelectedIndexChanged += delegate { folder.Clear(); };
            back.Click += delegate { choosing = false; message.Text = ""; DisplayPage(); password.Focus(); };
            next.Click += async delegate { await Advance(); };
            FormClosing += delegate(object sender, FormClosingEventArgs e) { if (busy && e.CloseReason == CloseReason.UserClosing) e.Cancel = true; };
            AcceptButton = next;
        }

        private void Add(Control control)
        {
            control.Margin = new Padding(0, 3, 0, 6);
            fields.Controls.Add(control, 0, fields.RowCount++);
        }
        private void Input(string label, Control control)
        {
            Add(new Label { Text = label, AutoSize = true });
            control.Dock = DockStyle.Fill;
            Add(control);
        }
        private void DisplayPage()
        {
            fields.SuspendLayout();
            fields.Controls.Clear();
            fields.RowCount = 0;
            heading.Text = choosing ? "Destino dos exames" : "Entrar na Gestão";
            Add(heading);
            if (choosing)
            {
                Input("Unidade hospitalar", units);
                Input("Pasta monitorada", folder);
                Add(browse);
                Add(new Label { AutoSize = true, MaximumSize = new Size(530, 0),
                    Text = "Os arquivos DICOM desta pasta e das subpastas, atuais e novos, serão enviados automaticamente à unidade selecionada." });
                next.Text = "Ativar envio automático";
                units.Focus();
            }
            else
            {
                Input("Usuário ou e-mail", user);
                Input("Senha", password);
                next.Text = "Consultar unidades";
            }
            Add(message);
            var actions = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill };
            actions.Controls.Add(next);
            if (choosing) actions.Controls.Add(back);
            Add(actions);
            fields.ResumeLayout(true);
        }

        private async Task Advance()
        {
            if (busy) return;
            busy = true;
            fields.Enabled = false;
            message.Text = choosing ? "Vinculando a origem DICOM…" : "Consultando as unidades da sua conta…";
            try
            {
                if (!choosing)
                {
                    if (String.IsNullOrWhiteSpace(user.Text) || password.Text.Length == 0) throw new InvalidOperationException("Informe o usuário e a senha da Gestão.");
                    var lookup = api.SignIn(user.Text.Trim(), password.Text);
                    password.Clear();
                    var options = await lookup;
                    if (options.Count == 0) throw new InvalidOperationException("A conta precisa de uma unidade ativa e de permissão para gerenciar origens DICOM na Gestão.");
                    folder.Clear();
                    units.Items.Clear();
                    units.Items.AddRange(options.ToArray());
                    choosing = true;
                    message.Text = "";
                    DisplayPage();
                    units.SelectedIndex = units.Items.Count == 1 ? 0 : -1;
                }
                else
                {
                    var unit = units.SelectedItem as UnitOption;
                    if (unit == null) throw new InvalidOperationException("Selecione a unidade hospitalar.");
                    var path = RouterFiles.CheckFolder(folder.Text, Binding.VendorRoot);
                    Directory.CreateDirectory(Binding.Home);
                    var binding = await api.Register(unit, path);
                    binding.Save();
                    Result = binding;
                }
            }
            catch (HttpRequestException) { message.Text = "Não foi possível conectar à API. Confira a rede e tente novamente."; }
            catch (TaskCanceledException) { message.Text = "A API demorou para responder. Tente novamente."; }
            catch (Exception e) { message.Text = e.Message; }
            finally { busy = false; fields.Enabled = true; }
            if (Result != null) { DialogResult = DialogResult.OK; Close(); }
        }

        internal async Task EndSession()
        {
            try { await api.SignOut(); }
            catch (HttpRequestException) {} catch (TaskCanceledException) {} catch (IOException) {}
            finally { api.Dispose(); }
        }
    }
}
