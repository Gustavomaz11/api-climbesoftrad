using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace ClimbeSoftRad.Desktop
{
    internal class SetupChecks
    {
        private static void Check(bool condition, string label)
        {
            if (!condition) throw new Exception(label);
        }

        private sealed class Fixture : HttpMessageHandler
        {
            internal readonly string Company = Guid.NewGuid().ToString(), Unit = Guid.NewGuid().ToString();
            internal readonly string SecondUnit = Guid.NewGuid().ToString();
            internal int ActiveUnits = 1;
            internal bool SignedOut;
            internal bool CanReprocess;
            internal readonly Guid Upload = Guid.NewGuid();
            internal string CloudStatus = "QUARANTINED", Reason = "Validação ou publicação indisponível. Reprocessamento necessário.";
            internal int ReprocessCalls;
            private string challenge;
            private readonly JavaScriptSerializer json = new JavaScriptSerializer();

            protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation)
            {
                Check(request.RequestUri.Scheme == "https", "HTTPS");
                var path = request.RequestUri.AbsolutePath;
                var data = request.Content == null ? null :
                    json.Deserialize<Dictionary<string, object>>(await request.Content.ReadAsStringAsync());
                object response;
                switch (path)
                {
                    case "/api/v1/auth/login":
                        challenge = (string)data["codeChallenge"];
                        Check((string)data["codeChallengeMethod"] == "S256", "PKCE");
                        response = new { authorizationCode = "fixture-code", state = data["state"] };
                        break;
                    case "/api/v1/auth/token":
                        using (var sha = SHA256.Create())
                            Check(Convert.ToBase64String(sha.ComputeHash(Encoding.ASCII.GetBytes((string)data["codeVerifier"])))
                                .TrimEnd('=').Replace('+', '-').Replace('/', '_') == challenge, "PKCE verifier");
                        Check(request.Headers.GetValues("Origin").Single() == "https://gestao.test", "Origin");
                        response = new { accessToken = "fixture-session" };
                        break;
                    case "/api/v1/auth/me":
                        Check(request.Headers.Authorization.Parameter == "fixture-session", "Management session");
                        var units = new[] { new { id = Unit, name = "Unidade A", active = true },
                            new { id = SecondUnit, name = "Unidade B", active = true } }
                            .Take(ActiveUnits).Concat(new[] { new { id = Guid.NewGuid().ToString(), name = "Desativada", active = false } }).ToArray();
                        response = new { companies = new[] {
                            new { id = Company, name = "Empresa A", units, allowedPortals = new[]{"configuracoes","hospital"}, permissions = CanReprocess ? new[]{"dicom.import","dicom.sources.manage","documents.validation.manage"} : new[]{"dicom.sources.manage"} },
                            new { id = "other", name = "Empresa B", units, allowedPortals = new[]{"hospital"}, permissions = new[]{"dicom.sources.manage"} }
                        }};
                        break;
                    case "/api/v1/dicom-sources":
                        Check(request.Headers.GetValues("X-Company-Id").Single() == Company &&
                            request.Headers.GetValues("X-Unit-Id").Single() == Unit && (string)data["unitId"] == Unit, "Unit scope");
                        response = new { unitId = Unit, id = Guid.NewGuid(), token = new string('s', 43) };
                        break;
                    case "/api/v1/auth/logout":
                        SignedOut = true;
                        return new HttpResponseMessage(HttpStatusCode.NoContent) { Content = new StringContent("") };
                    default:
                        Check(request.Headers.GetValues("X-Portal-Kind").Single() == "hospital", "Portal hospital");
                        if (path == "/api/v1/dicom-agent/uploads/" + Upload) {
                            Check(request.Method == HttpMethod.Get && request.Headers.Authorization.Parameter == new string('s',43), "Source-scoped status");
                            response = new { status = CloudStatus, validationReason = Reason };
                        } else if (path == "/api/v1/uploads/" + Upload + "/reprocess") {
                            Check(request.Method == HttpMethod.Post && request.Headers.Authorization.Parameter == "fixture-session", "Authenticated operator");
                            Check(request.Headers.GetValues("X-Company-Id").Single() == Company && request.Headers.GetValues("X-Unit-Id").Single() == Unit, "Scope of reprocessing");
                            ReprocessCalls++; response = new { status = "QUEUED" };
                        } else throw new Exception(path);
                        break;
                }
                return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(json.Serialize(response)) };
            }
        }

        private static async Task Run()
        {
            var fixture = new Fixture();
            using (var api = new ManagementApi(fixture, "https://api.test/api/v1", "https://gestao.test", "crm-web"))
            {
                var units = await api.SignIn("operador", "senha-sintetica");
                Check(units.Count == 1 && units[0].id == fixture.Unit, "Somente unidades ativas autorizadas");
                var binding = await api.Register(units[0], @"C:\Exames de teste");
                var config = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(binding.AgentConfiguration());
                Check((string)config["unitId"] == fixture.Unit && (string)config["token"] == new string('s', 43), "Credencial da origem");
                Check((string)config["source"] == "FOLDER" && (bool)config["requireTls"] && (bool)config["desktop"], "Recepção hospitalar por HTTPS");
                Check((string)config["watchDirectory"] == binding.Folder && binding.QueueDirectory.EndsWith(binding.SourceId), "Pasta e fila");
                await api.SignOut();
                Check(fixture.SignedOut, "Encerramento da sessão da Gestão");
                try {
                    await api.AuthorizeReprocessing(binding, "operador", "sintética");
                    throw new Exception("Conta sem permissão conseguiu reprocessar.");
                } catch (InvalidOperationException) {}
                fixture.CanReprocess = true;
                await api.AuthorizeReprocessing(binding, "operador", "sintética");
                Check(await api.Reprocess(binding, fixture.Upload), "Quarentena operacional reenfileirada");
                fixture.CloudStatus = "REJECTED";
                Check(!await api.Reprocess(binding, fixture.Upload), "Preservar rejeição");
                fixture.CloudStatus = "QUARANTINED"; fixture.Reason = "Metadados cadastrais exigem conferência.";
                Check(!await api.Reprocess(binding, fixture.Upload) && fixture.ReprocessCalls == 1, "Preservar quarentena clínica");
                await api.SignOut();
            }
        }
        private static IEnumerable<Control> ControlsIn(Control parent)
        {
            foreach (Control child in parent.Controls)
            {
                yield return child;
                foreach (var nested in ControlsIn(child)) yield return nested;
            }
        }

        private static async Task ConsultUnits(SetupForm form)
        {
            var inputs = ControlsIn(form).OfType<TextBox>().ToList();
            inputs.Single(input => !input.UseSystemPasswordChar).Text = "operador";
            inputs.Single(input => input.UseSystemPasswordChar).Text = "senha-sintetica";
            var consult = ControlsIn(form).OfType<Button>().Single(button => button.Text == "Consultar unidades");
            consult.PerformClick();
            for (int i = 0; !consult.Enabled && i < 200; i++) await Task.Delay(10);
            Check(consult.Enabled, "A consulta de unidades deve terminar.");
        }

        private static async Task CheckSelection(SetupForm form, Fixture fixture)
        {
            fixture.ActiveUnits = 0;
            await ConsultUnits(form);
            Check(ControlsIn(form).OfType<Label>().Any(label => label.Text.Contains("precisa de uma unidade ativa")),
                "Exibir orientação para a conta sem unidades disponíveis.");

            fixture.ActiveUnits = 1;
            await ConsultUnits(form);
            var units = ControlsIn(form).OfType<ComboBox>().SingleOrDefault();
            Check(units != null, "O login com uma unidade deve abrir a escolha da pasta.");
            Check(units.Items.Count == 1 && units.SelectedIndex == 0 && ((UnitOption)units.SelectedItem).id == fixture.Unit,
                "Pré-selecionar a única unidade retornada.");
            var folder = ControlsIn(form).OfType<TextBox>().Single();
            folder.Text = @"C:\Pasta da primeira conta";
            ControlsIn(form).OfType<Button>().Single(button => button.Text == "Trocar conta").PerformClick();

            fixture.ActiveUnits = 2;
            await ConsultUnits(form);
            units = ControlsIn(form).OfType<ComboBox>().Single();
            Check(units.Items.Count == 2 && units.SelectedIndex == -1 && folder.Text == "",
                "Uma nova consulta deve exibir as duas unidades e aguardar a escolha da pasta e do destino.");
            units.SelectedIndex = 1;
            Check(((UnitOption)units.SelectedItem).id == fixture.SecondUnit, "Selecionar outra unidade disponível.");
        }

        [STAThread] private static void Main()
        {
            Run().GetAwaiter().GetResult();
            Application.EnableVisualStyles();
            var fixture = new Fixture();
            Exception failure = null;
            using (var form = new SetupForm(new ManagementApi(fixture, "https://api.test/api/v1", "https://gestao.test", "crm-web")))
            {
                form.ShowInTaskbar = false;
                form.Opacity = 0;
                form.Shown += async delegate {
                    try { await CheckSelection(form, fixture); }
                    catch (Exception e) { failure = e; }
                    try { await form.EndSession(); }
                    finally { form.Close(); }
                };
                Application.Run(form);
            }
            if (failure != null) { Console.Error.WriteLine(failure.Message); Environment.ExitCode = 1; return; }
            Console.WriteLine("Login, assistente com zero, uma e duas unidades, troca de conta e vínculo verificados.");
        }
    }
}
