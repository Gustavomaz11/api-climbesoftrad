using System;
using System.Collections.Generic;
using System.Configuration;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace ClimbeSoftRad.Desktop
{
    internal sealed class UnitOption
    {
        public string id { get; set; }
        public string name { get; set; }
        public bool active { get; set; }
        internal string CompanyId, CompanyName;
        public override string ToString() { return name + "  ·  " + CompanyName; }
    }

    internal sealed class ManagementApi : IDisposable
    {
        private readonly HttpClient client;
        private readonly string origin, clientId;
        private string accessToken;
        private string sessionPortal = "configuracoes", reprocessSource, reprocessUnit, reprocessCompany;
        internal readonly string ApiUrl;

        internal ManagementApi() : this(
            new HttpClientHandler { AllowAutoRedirect = false },
            ConfigurationManager.AppSettings["ApiUrl"], ConfigurationManager.AppSettings["ManagementOrigin"],
            ConfigurationManager.AppSettings["OAuthClientId"]) {}

        internal ManagementApi(HttpMessageHandler handler, string apiUrl, string portalOrigin, string oauthClientId)
        {
            var api = HttpsAddress(apiUrl);
            origin = HttpsAddress(portalOrigin).GetLeftPart(UriPartial.Authority);
            clientId = oauthClientId;
            ApiUrl = api.AbsoluteUri.TrimEnd('/');
            client = new HttpClient(handler) { BaseAddress = new Uri(ApiUrl + "/"), Timeout = TimeSpan.FromSeconds(90) };
        }

        private static Uri HttpsAddress(string value)
        {
            Uri uri;
            if (!Uri.TryCreate(value, UriKind.Absolute, out uri) || uri.Scheme != Uri.UriSchemeHttps ||
                uri.UserInfo.Length + uri.Query.Length + uri.Fragment.Length != 0)
                throw new InvalidDataException("Confira o endereço HTTPS da API e da Gestão na configuração do aplicativo.");
            return uri;
        }

        private class LoginResult { public string authorizationCode { get; set; } public string state { get; set; } }
        private class TokenResult { public string accessToken { get; set; } }
        private class Company
        {
            public string id { get; set; }
            public string name { get; set; }
            public string[] allowedPortals { get; set; }
            public string[] permissions { get; set; }
            public UnitOption[] units { get; set; }
        }
        private class Member
        {
            public bool mustChangePassword { get; set; }
            public bool isPlatformAdmin { get; set; }
            public Company[] companies { get; set; }
        }
        private class Source { public Guid id { get; set; } public Guid unitId { get; set; } public string token { get; set; } }
        private class ApiError { public object message { get; set; } }
        private class UploadStatus { public string status { get; set; } public string validationReason { get; set; } }
        private static string Base64Url(byte[] bytes) { return Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_'); }
        private static string Nonce()
        {
            var bytes = new byte[32];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
            return Base64Url(bytes);
        }

        private async Task<T> Request<T>(string path, object body = null, UnitOption unit = null,
            string portal = "configuracoes", string sourceToken = null) where T : class
        {
            var json = new JavaScriptSerializer();
            using (var request = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, path))
            {
                if (body != null) request.Content = new StringContent(json.Serialize(body), Encoding.UTF8, "application/json");
                if (path == "auth/token" || path == "auth/logout")
                {
                    request.Headers.Add("Origin", origin);
                    request.Headers.Add("X-Requested-With", "XMLHttpRequest");
                }
                var credential = sourceToken ?? accessToken;
                if (credential != null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential);
                request.Headers.Add("X-Portal-Kind", portal);
                if (unit != null)
                {
                    request.Headers.Add("X-Company-Id", unit.CompanyId);
                    request.Headers.Add("X-Unit-Id", unit.id);
                }
                using (var response = await client.SendAsync(request))
                {
                    var text = response.Content == null ? "" : await response.Content.ReadAsStringAsync();
                    if (!response.IsSuccessStatusCode)
                    {
                        string message = null;
                        try { var error = json.Deserialize<ApiError>(text); if (error != null) message = error.message as string; }
                        catch (ArgumentException) {} catch (InvalidOperationException) {}
                        throw new IOException(message ?? "A API recusou a solicitação (HTTP " + (int)response.StatusCode + ").");
                    }
                    return String.IsNullOrWhiteSpace(text) ? null : json.Deserialize<T>(text);
                }
            }
        }

        private async Task<Member> Authenticate(string user, string password, string portal)
        {
            if (accessToken != null) await SignOut();
            sessionPortal = portal;
            var verifier = Nonce();
            var state = Nonce();
            string challenge;
            using (var sha = SHA256.Create()) challenge = Base64Url(sha.ComputeHash(Encoding.ASCII.GetBytes(verifier)));
            var login = await Request<LoginResult>("auth/login", new { email = user, password, clientId,
                codeChallenge = challenge, codeChallengeMethod = "S256", state, remember = false }, portal: portal);
            if (login == null || login.state != state || String.IsNullOrWhiteSpace(login.authorizationCode))
                throw new InvalidDataException("Resposta de autenticação inválida.");
            var token = await Request<TokenResult>("auth/token", new { grantType = "authorization_code", clientId,
                login.authorizationCode, codeVerifier = verifier }, portal: portal);
            if (token == null || String.IsNullOrWhiteSpace(token.accessToken)) throw new InvalidDataException("Sessão inválida.");
            accessToken = token.accessToken;
            var member = await Request<Member>("auth/me", portal: portal);
            if (member.mustChangePassword) throw new InvalidOperationException("Altere sua senha na Gestão e entre novamente.");
            return member;
        }

        internal async Task<List<UnitOption>> SignIn(string user, string password)
        {
            var member = await Authenticate(user, password, "configuracoes");
            var units = new List<UnitOption>();
            foreach (var company in member.companies)
            {
                if (!member.isPlatformAdmin && (!(company.allowedPortals ?? new string[0]).Contains("configuracoes") ||
                    !(company.permissions ?? new string[0]).Contains("dicom.sources.manage"))) continue;
                foreach (var unit in company.units.Where(u => u.active))
                {
                    unit.CompanyId = company.id;
                    unit.CompanyName = company.name;
                    units.Add(unit);
                }
            }
            return units.OrderBy(u => u.CompanyName).ThenBy(u => u.name).ToList();
        }

        internal async Task AuthorizeReprocessing(Binding binding, string user, string password)
        {
            if (!String.Equals(ApiUrl, binding.ApiUrl, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("O endereço da API da instalação mudou. Confira a configuração da unidade.");
            var member = await Authenticate(user, password, "hospital");
            var allowed = member.companies.Any(c => c.id == binding.CompanyId && c.units.Any(u => u.active && u.id == binding.UnitId) &&
                (member.isPlatformAdmin || ((c.allowedPortals ?? new string[0]).Contains("hospital") &&
                (c.permissions ?? new string[0]).Contains("documents.validation.manage") && (c.permissions ?? new string[0]).Contains("dicom.import"))));
            if (!allowed) throw new InvalidOperationException("A conta precisa de acesso ao hospital e de permissão para reprocessar uploads nesta unidade.");
            reprocessSource = binding.SourceId; reprocessUnit = binding.UnitId; reprocessCompany = binding.CompanyId;
        }

        internal async Task<bool> Reprocess(Binding binding, Guid uploadId)
        {
            if (accessToken == null || String.IsNullOrEmpty(reprocessSource) || reprocessSource != binding.SourceId ||
                reprocessUnit != binding.UnitId || reprocessCompany != binding.CompanyId || !String.Equals(ApiUrl, binding.ApiUrl, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Entre com uma conta autorizada para reprocessar.");
            // Confirm source ownership and the current hold before using the operator's separate permission.
            var upload = await Request<UploadStatus>("dicom-agent/uploads/" + uploadId.ToString("D"), portal: "hospital", sourceToken: binding.Token);
            if (upload == null || upload.status != "QUARANTINED") return false;
            switch (upload.validationReason)
            {
                case "Validação ou publicação indisponível. Reprocessamento necessário.":
                case "Ingestão indisponível ou origem sem autorização. Reprocessamento necessário.":
                    var unit = new UnitOption { id = binding.UnitId, CompanyId = binding.CompanyId };
                    var result = await Request<UploadStatus>("uploads/" + uploadId.ToString("D") + "/reprocess", new {}, unit, "hospital");
                    if (result == null || result.status != "QUEUED") throw new IOException("A API não confirmou o reprocessamento.");
                    return true;
                default: return false;
            }
        }

        internal async Task<Binding> Register(UnitOption unit, string folder)
        {
            var source = await Request<Source>("dicom-sources", new { unitId = unit.id, name = "Envio DICOM · " + Environment.MachineName }, unit);
            if (source == null || source.unitId != Guid.Parse(unit.id) || source.id == Guid.Empty ||
                !System.Text.RegularExpressions.Regex.IsMatch(source.token ?? "", "^[A-Za-z0-9_-]{43}$"))
                throw new InvalidDataException("A API não confirmou a origem DICOM da unidade selecionada.");
            return new Binding { ApiUrl = ApiUrl, CompanyId = unit.CompanyId, UnitId = source.unitId.ToString(),
                SourceId = source.id.ToString(), UnitName = unit.name, CompanyName = unit.CompanyName, Folder = folder, Token = source.token };
        }

        internal async Task SignOut()
        {
            if (accessToken == null) return;
            try { await Request<object>("auth/logout", new {}, portal: sessionPortal); }
            finally { accessToken = null; reprocessSource = reprocessUnit = reprocessCompany = null; }
        }
        public void Dispose() { client.Dispose(); }
    }
}
