using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: AssemblyTitle("ClimbeSoftRad Router")]
[assembly: AssemblyProduct("ClimbeSoftRad Router")]
[assembly: AssemblyCompany("ClimbeSoftRad")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace ClimbeSoftRad.Review {
  internal static class Program {
    [STAThread] static void Main(string[] args) {
      bool first;
      using(var mutex=new Mutex(true,"Local\\ClimbeSoftRadRouterRevisao-"+System.Security.Principal.WindowsIdentity.GetCurrent().User.Value,out first))
      using(var show=new EventWaitHandle(false,EventResetMode.AutoReset,"Local\\ClimbeSoftRadAbrirRevisao-"+System.Security.Principal.WindowsIdentity.GetCurrent().User.Value)) {
        if(!first) { if(!args.Contains("--bandeja")) show.Set(); return; }
        Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
        try {
          using(var form=new ReviewForm(args.Contains("--bandeja"),show)) Application.Run(form);
        } catch(Exception e) { MessageBox.Show(e.Message,"ClimbeSoftRad Router",MessageBoxButtons.OK,MessageBoxIcon.Error); }
      }
    }
  }
  internal sealed class ReviewForm:Form {
    private readonly Label unit=new Label(), folder=new Label(), status=new Label();
    private readonly ListView list=new ListView {View=View.Details,CheckBoxes=true,FullRowSelect=true,Dock=DockStyle.Fill,HideSelection=false};
    private readonly Button config=new Button {Text="Configurar"}, select=new Button{Text="Marcar pendentes"}, prepare=new Button{Text="Preparar lote"}, portal=new Button{Text="Abrir Portal Hospital"};
    private readonly NotifyIcon tray=new NotifyIcon();
    private readonly System.Windows.Forms.Timer timer=new System.Windows.Forms.Timer{Interval=1000};
    private readonly EventWaitHandle showRequest;
    private ReviewDevice device;
    private LocalQueue queue;
    private bool busy, syncing, exiting;
    private DateTime nextScan=DateTime.MinValue,nextPing=DateTime.MinValue;
    private string queueInfo="", presence="";
    internal ReviewForm(bool startup,EventWaitHandle showRequest) {
      this.showRequest=showRequest;
      Text="ClimbeSoftRad Router"; AutoScaleMode=AutoScaleMode.Dpi; MinimumSize=new Size(700,430); Size=new Size(850,560);
      StartPosition=FormStartPosition.CenterScreen; Font=new Font("Segoe UI",10); Icon=SystemIcons.Application;
      var layout=new TableLayoutPanel {Dock=DockStyle.Fill,Padding=new Padding(16),ColumnCount=1,RowCount=6};
      for(int i=0;i<6;i++) layout.RowStyles.Add(i==3?new RowStyle(SizeType.Percent,100):new RowStyle(SizeType.AutoSize));
      unit.AutoSize=true; unit.Font=new Font(Font,FontStyle.Bold); folder.AutoSize=true; status.AutoSize=true;
      layout.Controls.Add(unit,0,0); layout.Controls.Add(folder,0,1);
      var hint=new Label {AutoSize=true,Text="Marque os exames que o hospital vai conferir. O envio exige confirmação no portal.",Padding=new Padding(0,8,0,8)};
      layout.Controls.Add(hint,0,2);
      list.Columns.Add("Arquivo",475); list.Columns.Add("Tamanho",120);
      layout.Controls.Add(list,0,3);
      var bar=new FlowLayoutPanel {AutoSize=true,Dock=DockStyle.Fill,Padding=new Padding(0,6,0,4)};
      foreach(var b in new[]{config,select,prepare,portal}) { b.AutoSize=true; bar.Controls.Add(b); }
      layout.Controls.Add(bar,0,4); layout.Controls.Add(status,0,5); Controls.Add(layout);
      config.Click+=async delegate { await Configure(); }; select.Click+=delegate {foreach(ListViewItem item in list.Items) item.Checked=true;};
      prepare.Click+=async delegate {await Export();}; portal.Click+=delegate {OpenPortal(ReviewDevice.Hospital);};
      var menu=new ContextMenuStrip(); menu.Items.Add("Abrir fila",null,delegate {Reveal();});
      menu.Items.Add("Sair do Router",null,delegate {if(busy) { Reveal(); return; } exiting=true; Close();});
      tray.Text="ClimbeSoftRad Router · revisão local"; tray.Icon=Icon; tray.ContextMenuStrip=menu; tray.Visible=true; tray.DoubleClick+=delegate{Reveal();};
      device=ReviewDevice.Current(); Bind();
      timer.Tick+=async delegate {await Tick();};
      Shown+=delegate { if(startup) Hide(); timer.Start(); };
      FormClosing+=delegate(object s,FormClosingEventArgs e) {
        if(!exiting && e.CloseReason==CloseReason.UserClosing) { e.Cancel=true; Hide(); }
      };
    }
    private void Reveal() {Show();WindowState=FormWindowState.Normal;Activate();}
    private void Bind() {
      queue=device==null?null:new LocalQueue(ReviewDevice.Home,device.unitId);
      unit.Text=device==null?"Unidade ainda não vinculada":device.unitName;
      folder.Text=device==null?"Em Configurar, escolha o perfil da Gestão e a pasta de exames.":device.folder;
      presence=""; queueInfo=""; nextScan=DateTime.MinValue; nextPing=DateTime.MinValue; Render();
    }
    private void Render() {
      var marks=new HashSet<string>(list.CheckedItems.Cast<ListViewItem>().Select(x=>((Entry)x.Tag).hash));
      var pending=queue==null?new List<Entry>():queue.Data.entries.Where(x=>!x.prepared).ToList();
      list.BeginUpdate();
      try {
        list.Items.Clear();
        foreach(var e in pending) {
          var row=new ListViewItem(e.name){Tag=e,Checked=marks.Contains(e.hash)};
          row.SubItems.Add((e.size/1024d).ToString("N0")+" KB");list.Items.Add(row);
        }
      } finally {list.EndUpdate();}
      status.Text=String.Join("   ",new[]{pending.Count+" pendente(s)",presence,queueInfo}.Where(s=>!String.IsNullOrEmpty(s)));
      config.Enabled=!busy; select.Enabled=prepare.Enabled=!busy && pending.Count>0;
    }
    private void Operation(bool active) {busy=active;config.Enabled=!active;select.Enabled=prepare.Enabled=!active && list.Items.Count>0;}
    private async Task Tick() {
      if(showRequest.WaitOne(0)) Reveal();
      if(device==null) return;
      if(!syncing && DateTime.UtcNow>=nextPing) {nextPing=DateTime.UtcNow.AddSeconds(25); _=Ping(device);}
      if(busy || DateTime.UtcNow<nextScan) return;
      Operation(true);
      try {await Task.Run(()=>queue.Scan(device.folder,Path.GetDirectoryName(ReviewDevice.Home)));queueInfo=queue.Warning??"";}
      catch(Exception e) {queueInfo=e.Message;}
      finally {nextScan=DateTime.UtcNow.AddSeconds(5); Operation(false);Render();}
    }
    private async Task Ping(ReviewDevice current) {
      syncing=true;
      try { bool ok=await current.Heartbeat(); if(current==device) presence=ok?"Online na Gestão":"Vínculo indisponível"; }
      catch (HttpRequestException) {presence="Sem conexão com a Gestão";} catch(TaskCanceledException) {presence="Sem conexão com a Gestão";}
      finally {syncing=false;}
    }
    private async Task Configure() {
      if(busy)return; Operation(true);
      try {
        using(var pick=new OpenFileDialog{Title="Abrir perfil da unidade baixado na Gestão",Filter="Perfil do Router (router.profile.json)|router.profile.json|Arquivo JSON (*.json)|*.json"}) {
          if(pick.ShowDialog(this)!=DialogResult.OK)return;
          if(new FileInfo(pick.FileName).Length>32768) throw new InvalidDataException("Perfil inválido.");
          var envelope=LocalQueue.Json.Deserialize<ReviewDevice.Envelope>(File.ReadAllText(pick.FileName));
          var profile=ReviewDevice.Preview(envelope);
          using(var dir=new FolderBrowserDialog{Description="Escolha a pasta DICOM de "+profile.unitName,SelectedPath=device!=null?device.folder:Directory.Exists(@"D:\dicom")?@"D:\dicom":""}) {
            if(dir.ShowDialog(this)!=DialogResult.OK)return;
            if(MessageBox.Show(this,profile.unitName+"\r\n"+dir.SelectedPath+"\r\n\r\nMonitorar esta pasta e informar à Gestão quando este computador estiver online? Os exames ficam locais até a confirmação do lote no Hospital.","Confirmar unidade e pasta",MessageBoxButtons.YesNo,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)!=DialogResult.Yes)return;
            device=await ReviewDevice.Enroll(envelope,dir.SelectedPath); Bind();
          }
        }
      } catch(Exception e) {MessageBox.Show(this,e.Message,"Configuração",MessageBoxButtons.OK,MessageBoxIcon.Exclamation);}
      finally {Operation(false);Render();}
    }
    private async Task Export() {
      if(busy || queue==null)return; var selected=list.CheckedItems.Cast<ListViewItem>().Select(x=>(Entry)x.Tag).ToList();
      if(selected.Count==0) {MessageBox.Show(this,"Marque ao menos um arquivo da fila.");return;}
      Operation(true);
      try {
        using(var dest=new SaveFileDialog{Title="Salvar lote para conferência no Hospital",Filter="Lote do Router (*.csrlote)|*.csrlote",DefaultExt="csrlote",FileName="Lote-"+DateTime.Now.ToString("yyyyMMdd-HHmmss")+".csrlote"}) {
          if(dest.ShowDialog(this)!=DialogResult.OK)return;
          await Task.Run(()=>queue.Export(selected,dest.FileName));
          if(MessageBox.Show(this,"Lote salvo em "+dest.FileName+".\r\n\r\nAbrir o Portal Hospital para escolher o lote e confirmar o envio para "+device.unitName+"?","Lote preparado",MessageBoxButtons.YesNo,MessageBoxIcon.Information)==DialogResult.Yes) OpenPortal(ReviewDevice.Hospital);
        }
      } catch(Exception e) {MessageBox.Show(this,e.Message,"Preparar lote",MessageBoxButtons.OK,MessageBoxIcon.Exclamation);}
      finally {Operation(false);Render();}
    }
    private void OpenPortal(string url) { try{Process.Start(new ProcessStartInfo(url){UseShellExecute=true});}catch(Exception e){MessageBox.Show(this,e.Message);} }
    protected override void Dispose(bool dispose) {if(dispose){timer.Stop();timer.Dispose();tray.Visible=false;tray.Dispose();}base.Dispose(dispose);}
  }
}
