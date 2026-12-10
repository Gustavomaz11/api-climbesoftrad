using System;
using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;

namespace ClimbeSoftRad.Review {
  internal sealed class ReviewDevice {
    internal const string Hospital = "https://hospital-climbesoftrad.vercel.app/dashboard?router=1";
    internal const string Management = "https://gestao-climbesoftrad.vercel.app/settings/units/list";
    internal static readonly string Home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"ClimbeSoftRad","RouterRevisao");
    private static readonly HttpClient Api = new HttpClient(new HttpClientHandler {AllowAutoRedirect=false,UseCookies=false}) {
      BaseAddress=new Uri("https://api-climbesoftrad.onrender.com/api/v1/router/review/"),Timeout=TimeSpan.FromSeconds(25)};
    public string unitId {get;set;} public string unitName {get;set;} public string folder {get;set;}
    public string deviceId {get;set;} public string credential {get;set;}
    internal sealed class Envelope { public string payload {get;set;} public string signature {get;set;} }
    internal sealed class Profile { public string kind {get;set;} public string unitId {get;set;} public string unitName {get;set;} }
    internal static Profile Preview(Envelope e) {
      if(e==null || String.IsNullOrEmpty(e.payload) || String.IsNullOrEmpty(e.signature)) throw new InvalidDataException("Selecione o perfil que acompanha o instalador.");
      var p=LocalQueue.Json.Deserialize<Profile>(Encoding.UTF8.GetString(Convert.FromBase64String(e.payload)));
      Guid id;
      if(p==null || p.kind!="hospital-review-v1" || !Guid.TryParse(p.unitId,out id) || String.IsNullOrWhiteSpace(p.unitName)) throw new InvalidDataException("Perfil de revisão inválido.");
      return p;
    }
    private static string Binding(string unit) { return Path.Combine(Home,new Guid(unit).ToString("D"),"vinculo.dat"); }
    private static ReviewDevice Read(string path) {
      return LocalQueue.Json.Deserialize<ReviewDevice>(Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(path),null,DataProtectionScope.CurrentUser)));
    }
    internal static ReviewDevice Current() {
      var path=Path.Combine(Home,"unidade.txt");
      return File.Exists(path) ? Read(Binding(File.ReadAllText(path))) : null;
    }
    private void Save(string file) {
      Directory.CreateDirectory(Path.GetDirectoryName(file));
      RouterFiles.Atomic(file,ProtectedData.Protect(Encoding.UTF8.GetBytes(LocalQueue.Json.Serialize(this)),null,DataProtectionScope.CurrentUser));
    }
    internal static async Task<ReviewDevice> Enroll(Envelope profile,string folder) {
      var unit=Preview(profile);
      folder=RouterFiles.CheckFolder(folder, Path.GetDirectoryName(Home));
      Directory.CreateDirectory(Home);
      foreach(var file in Directory.GetDirectories(Home)) {
        var path=Path.Combine(file,"vinculo.dat");
        if(!File.Exists(path) || String.Equals(path,Binding(unit.unitId),StringComparison.OrdinalIgnoreCase)) continue;
        var other=Read(path);
        if(String.IsNullOrEmpty(other.folder)) continue;
        var a=folder.TrimEnd('\\')+"\\"; var b=other.folder.TrimEnd('\\')+"\\";
        if(a.StartsWith(b,StringComparison.OrdinalIgnoreCase) || b.StartsWith(a,StringComparison.OrdinalIgnoreCase))
          throw new IOException("A pasta já pertence a outra unidade neste computador.");
      }
      var binding=Binding(unit.unitId); var pending=binding+".pendente";
      var device=File.Exists(binding) ? Read(binding) : File.Exists(pending) ? Read(pending) : null;
      if(device==null) {
        var bytes=new byte[32]; using(var rnd=RandomNumberGenerator.Create()) rnd.GetBytes(bytes);
        device=new ReviewDevice {unitId=unit.unitId,deviceId=Guid.NewGuid().ToString(),credential="rv1_"+Convert.ToBase64String(bytes).TrimEnd('=').Replace('+','-').Replace('/','_')};
        device.Save(pending);
      }
      using(var body=new StringContent(LocalQueue.Json.Serialize(new {profile,device.deviceId,device.credential}),Encoding.UTF8,"application/json"))
      using(var reply=await Api.PostAsync("enroll",body)) {
        if(!reply.IsSuccessStatusCode) throw new IOException("Vínculo recusado. Confira a conexão e a validade do perfil na Gestão. HTTP "+(int)reply.StatusCode+".");
        var result=LocalQueue.Json.Deserialize<Profile>(await reply.Content.ReadAsStringAsync());
        if(result==null || result.unitId!=unit.unitId || String.IsNullOrEmpty(result.unitName)) throw new InvalidDataException("A unidade retornada pela Gestão é inválida.");
        device.unitName=result.unitName;
      }
      device.folder=folder; device.Save(binding);
      RouterFiles.Atomic(Path.Combine(Home,"unidade.txt"),Encoding.UTF8.GetBytes(device.unitId));
      if(File.Exists(pending)) File.Delete(pending);
      return device;
    }
    internal async Task<bool> Heartbeat() {
      // This credential is accepted only for presence. No file, path or patient data is included.
      using(var request=new HttpRequestMessage(HttpMethod.Post,"heartbeat")) {
        request.Headers.Authorization=new AuthenticationHeaderValue("Bearer",credential);
        using(var response=await Api.SendAsync(request)) return response.IsSuccessStatusCode;
      }
    }
  }
}
