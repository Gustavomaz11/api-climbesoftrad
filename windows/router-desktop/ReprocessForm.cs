using System;
using System.Drawing;
using System.Net.Http;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace ClimbeSoftRad.Desktop
{
    internal sealed class ReprocessForm : Form
    {
        private readonly TextBox user = new TextBox { MaxLength = 254 }, password = new TextBox { MaxLength = 128, UseSystemPasswordChar = true };
        private readonly Button submit = new Button { Text = "Solicitar reprocessamento", AutoSize = true };
        private readonly Label message = new Label { AutoSize = true, MaximumSize = new Size(435, 0) };
        private bool busy;
        internal int Requested { get; private set; }

        internal ReprocessForm(Binding binding, Guid[] uploads)
        {
            Text = "Reprocessar na API";
            Font = new Font("Segoe UI", 10);
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoSize = true;
            AutoSizeMode = AutoSizeMode.GrowAndShrink;
            StartPosition = FormStartPosition.CenterParent;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MinimizeBox = MaximizeBox = false;
            var fields = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(18), AutoSize = true, ColumnCount = 1 };
            fields.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 440));
            var instructions = new Label { AutoSize = true, MaximumSize = new Size(435, 0), Text = String.Format(
                "A API verificará novamente até {0} arquivo(s) já enviados para {1}. Use uma conta autorizada após corrigir a falha do servidor.", uploads.Length, binding.UnitName) };
            foreach (var control in new Control[] { instructions, new Label { Text = "Usuário ou e-mail", AutoSize = true }, user,
                new Label { Text = "Senha", AutoSize = true }, password, message, submit })
            {
                if (control is TextBox) control.Dock = DockStyle.Fill;
                control.Margin = new Padding(0, 4, 0, 4);
                fields.Controls.Add(control, 0, fields.RowCount++);
            }
            Controls.Add(fields);
            AcceptButton = submit;
            FormClosing += delegate(object sender, FormClosingEventArgs e) { if (busy && e.CloseReason == CloseReason.UserClosing) e.Cancel = true; };
            submit.Click += async delegate {
                if (String.IsNullOrWhiteSpace(user.Text) || password.Text.Length == 0) { message.Text = "Informe seu usuário e senha."; return; }
                busy = true;
                fields.Enabled = false;
                message.Text = "Consultando autorização para esta unidade…";
                var complete = false;
                try
                {
                    using (var api = new ManagementApi())
                    {
                        Exception failure = null;
                        try
                        {
                            var login = api.AuthorizeReprocessing(binding, user.Text.Trim(), password.Text);
                            password.Clear();
                            await login;
                            for (int i = 0; i < uploads.Length; i++)
                            {
                                message.Text = String.Format("Consultando arquivo {0} de {1}…", i + 1, uploads.Length);
                                if (await api.Reprocess(binding, uploads[i])) Requested++;
                            }
                            complete = true;
                        }
                        catch (Exception e) { failure = e; }
                        try { await api.SignOut(); }
                        catch (HttpRequestException) {} catch (TaskCanceledException) {} catch (System.IO.IOException) {}
                        if (failure != null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw();
                    }
                }
                catch (HttpRequestException) { message.Text = "A conexão com a API falhou."; }
                catch (TaskCanceledException) { message.Text = "A API demorou para responder."; }
                catch (Exception e) { message.Text = e.Message; }
                finally { fields.Enabled = true; busy = false; }
                if (complete || Requested > 0) {
                    MessageBox.Show(this, String.Format("{0} solicitação(ões) de reprocessamento confirmada(s).", Requested) +
                        (complete ? "" : Environment.NewLine + message.Text), Text);
                    DialogResult = DialogResult.OK;
                }
            };
        }
    }
}
