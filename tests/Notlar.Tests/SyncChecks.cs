using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using Notlar;
using Notlar.Sync;

static class SyncChecks
{
    private sealed class Host(string root) : ISyncHost
    {
        public Notebook Book = new();
        public AttachmentStore Attachments { get; } = new(Path.Combine(root,"attachments"));
        public Task<(Manifest Manifest,string NotebookId)> ManifestAsync() => Task.FromResult((Manifest.Of(Book,Attachments),Book.Id));
        public Task<List<Note>> NotesAsync(IReadOnlyList<string> ids) => Task.FromResult(Book.Notes.Where(n=>ids.Contains(n.Id)).Select(SyncMerge.Clone).ToList());
        public Task<Attachment?> AttachmentAsync(string id) => Task.FromResult(Book.Notes.SelectMany(n=>n.Attachments).FirstOrDefault(a=>a.Id==id));
        public Task<SyncMerge.Result> ApplyAsync(List<Note> notes,List<PurgeStamp> purges,string name,IReadOnlySet<string> plain) => Task.FromResult(SyncMerge.Apply(Book,notes,purges,name,plain));
        public Task DeviceSeenAsync(string id,string name) => Task.CompletedTask;
    }
    public static void Run(string root, Action<bool,string> check)
    {
        using var keys=new SyncKeys(new byte[32]);
        var note=new Note { Title="Türkçe 🔐", Text="secret" };
        var sealedNote=keys.Seal(note);
        check(keys.Open(note.Id,note.Revision,sealedNote).Text=="secret","Sync note encryption round trip");
        sealedNote[^1]^=1;
        bool rejected=false;try { keys.Open(note.Id,note.Revision,sealedNote); }catch(CryptographicException){rejected=true;}
        check(rejected,"Sync rejects tampered ciphertext");
        var book=new Notebook { Notes=[note] };
        var edited=SyncMerge.Clone(note);edited.Text="phone edit";edited.Updated=note.Updated.AddSeconds(1);
        var result=SyncMerge.Apply(book,[edited],[],"phone");
        check(result.Conflicts==1 && book.Notes.Count==2 && book.Notes.Any(n=>n.Text=="secret") && book.Notes.Any(n=>n.Text=="phone edit"),"Sync preserves equal-revision conflicting edits");
        SyncMerge.Apply(book,[edited],[],"phone");
        check(book.Notes.Count==2,"Sync conflict replay does not duplicate copies");
        var archived=SyncMerge.Clone(book.Notes.First(n=>n.Id==note.Id));archived.Archived=true;archived.Revision++;archived.Updated=archived.Updated.AddSeconds(5);
        SyncMerge.Apply(book,[archived],[],"phone");
        check(book.Notes.First(n=>n.Id==note.Id).Archived && !SyncMerge.SameContent(edited,archived),"Archiving on one device reaches the other through sync");
        SyncMerge.Apply(book,[],[new(note.Id,99)],"phone");
        SyncMerge.Apply(book,[note],[],"phone");
        check(!book.Notes.Any(n=>n.Id==note.Id),"Purge prevents stale note resurrection");
        // What the PC learned from a phone (last version applied, where its stale edits go) outlives a restart of the app.
        string memoryPath=Path.Combine(root,"memory-test","memory.bin");
        var memory=new SyncMemory(memoryPath);memory.RecordApplied("phone","note","print");memory.RecordConflictCopy("phone","note","base","copy");memory.Save();
        var reloaded=new SyncMemory(memoryPath);
        check(reloaded.Applied("phone","note")=="print" && reloaded.ConflictCopy("phone","note")==("base","copy") && !File.ReadAllText(memoryPath).Contains("print"),"Sync memory survives a restart and is stored protected");
        File.WriteAllBytes(memoryPath,[1,2,3]);
        check(new SyncMemory(memoryPath).Applied("phone","note")==null,"An unreadable sync memory file just starts empty");
        var host=new Host(Path.Combine(root,"sync-test"));
        var media=host.Attachments.Import(new MemoryStream(Encoding.UTF8.GetBytes("desktop attachment")),"desktop.png","image/png");
        host.Book.Notes.Add(new Note { Title="Desktop",Text="from PC",Attachments=[media] });
        using var service=new SyncService(Path.Combine(root,"sync-test"),host);
        // A random port pair can be taken by something else on this machine; try a few before giving up.
        for(int attempt=0;attempt<5&&!service.Running;attempt++){service.Settings.Port=Random.Shared.Next(48000,58000);service.Start();}
        check(service.Running,"HTTPS sync server starts");
        check(service.PairCode==null && service.TryPair("000000")==null,"No pairing code exists until the sync window asks for one");
        string burn=service.NewPairCode();
        for(int i=0;i<5;i++)check(service.TryPair(burn=="111111"?"222222":"111111")==null,"Wrong pairing code attempt "+(i+1)+" is refused");
        check(service.PairCode==null && service.TryPair(burn)==null,"Five wrong attempts burn the pairing code");
        var clock=DateTimeOffset.UtcNow;service.Clock=()=>clock;
        string first=service.NewPairCode();
        check(first.Length==6 && first.All(char.IsAsciiDigit) && service.CurrentPairCode()==first && service.PairCodeSecondsLeft==SyncService.PairCodeSeconds,"A fresh six-digit pairing code is shown with a full countdown");
        clock=clock.AddSeconds(SyncService.PairCodeSeconds-1);
        check(service.CurrentPairCode()==first && service.PairCodeSecondsLeft==1,"The code stays the same until its minute is over");
        clock=clock.AddSeconds(1);
        string second=service.CurrentPairCode();
        check(second!=first && service.PairCode==second,"After a minute the window shows a new code");
        clock=clock.AddSeconds(SyncService.PairCodeGraceSeconds/2);
        var graced=service.TryPair(first);
        check(graced!=null && graced.Length==32 && service.PairCode==null,"The previous code still works briefly for someone mid-typing, then every code is spent");
        CryptographicOperations.ZeroMemory(graced!);
        string third=service.NewPairCode();clock=clock.AddSeconds(SyncService.PairCodeSeconds+1);
        check(service.TryPair(third)==null,"A code older than a minute is refused");
        string code=service.NewPairCode();
        string script=Path.GetFullPath("tests/Notlar.Tests/sync-integration.mjs");
        var start=new ProcessStartInfo("node") { UseShellExecute=false,RedirectStandardOutput=true,RedirectStandardError=true,CreateNoWindow=true };
        start.ArgumentList.Add(script);start.ArgumentList.Add(service.Port.ToString());
        start.Environment["NOTEBOOK_TEST_KEY"]=Convert.ToBase64String(service.Settings.Key());
        start.Environment["NOTEBOOK_TEST_CODE"]=code;
        // Only the isolated test client bypasses TLS trust, using a newly generated test CA.
        start.Environment["NODE_TLS_REJECT_UNAUTHORIZED"]="0";
        var coming=new List<(string Id,int? Percent)>();service.IncomingChanged+=id=>{lock(coming)coming.Add((id,service.Incoming(id)));};
        using var process=Process.Start(start)!;
        var stdout=process.StandardOutput.ReadToEndAsync();var stderr=process.StandardError.ReadToEndAsync();
        if(!process.WaitForExit(45000)){process.Kill(true);throw new Exception("Sync integration timed out");}
        Console.WriteLine(stdout.GetAwaiter().GetResult());
        if(process.ExitCode!=0)throw new Exception(stderr.GetAwaiter().GetResult());
        check(service.PairCode==null,"A used pairing code cannot be used again");
        check(host.Book.Notes.Any(n=>n.Title=="Phone" && n.Archived),"WebCrypto phone uploads encrypted note to C#, archive flag included");
        var phone=host.Book.Notes.First(n=>n.Title=="Phone");
        using var output=new MemoryStream();host.Attachments.Decrypt(phone.Attachments.First(a=>a.Name=="phone.png"),output);
        check(Encoding.UTF8.GetString(output.ToArray())=="phone attachment","WebCrypto attachment decrypts on desktop");
        var clipMeta=phone.Attachments.First(a=>a.Name.EndsWith(".mov"));
        var deadline=DateTime.UtcNow.AddSeconds(15);while(!host.Attachments.Exists(clipMeta)&&DateTime.UtcNow<deadline)Thread.Sleep(50);
        using var clipOut=new MemoryStream();host.Attachments.Decrypt(clipMeta,clipOut);var clipBytes=clipOut.ToArray();
        bool exact=clipBytes.Length==2621440+123;for(int i=0;exact&&i<clipBytes.Length;i++)exact=clipBytes[i]==(byte)((i*7+3)&255);
        check(exact,"A multi-chunk video from the phone arrives on the desktop byte for byte (no re-encoding anywhere)");
        var resumedMeta=host.Book.Notes.First(n=>n.Title=="Resume").Attachments[0];
        using var resumedOut=new MemoryStream();host.Attachments.Decrypt(resumedMeta,resumedOut);var resumedBytes=resumedOut.ToArray();
        bool whole=resumedBytes.Length==700000;for(int i=0;whole&&i<resumedBytes.Length;i++)whole=resumedBytes[i]==(byte)((i*7+3)&255);
        check(whole && !Directory.GetFiles(host.Attachments.Directory,"*.part").Any(),"A file whose link dropped halfway carries on from where it stopped and arrives whole, leaving nothing half-written behind");
        var ghost=phone.Attachments.First(a=>a.Name=="ghost.png");
        while((service.Incoming(clipMeta.Id)!=null||service.Incoming(ghost.Id)!=null)&&DateTime.UtcNow<deadline)Thread.Sleep(50);
        lock(coming)check(coming.Any(e=>e.Id==clipMeta.Id&&e.Percent is >0 and <100) && coming.Any(e=>e.Id==ghost.Id&&e.Percent==0) && service.Incoming(clipMeta.Id)==null && service.Incoming(ghost.Id)==null && !host.Attachments.Exists(ghost),
            "A file on its way from the phone counts along in percent and stops being 'on its way' once it is here, or once the phone says it has none");
        check(host.Book.Notes.Count(n=>n.Title.Contains("conflict copy"))==1 && host.Book.Notes.Single(n=>n.Title.Contains("conflict copy")).Text=="offline phone edit, continued","Divergent base creates one conflict copy, and further edits on the same stale base go into it");
        // The PC keeps a short log of what phones did, and warns when one keeps failing the TLS handshake (lost trust).
        service.LogEvent(System.Net.IPAddress.Parse("192.168.9.9"),"probe");service.LogEvent(System.Net.IPAddress.Loopback,"local");
        check(service.Log.Count==1 && service.Log[0].Contains("192.168.9.9") && service.Log[0].EndsWith("probe"),"Recent connections are logged with the phone's address; local traffic is left out");
        var lan=Certificates.LanAddresses().FirstOrDefault();
        if(lan!=null){
            bool warned=false;service.TrustProblem+=()=>warned=true;
            // A phone abandoning its slower attempt hangs up mid-handshake: that is not a refused certificate.
            for(int i=0;i<4;i++){using var quiet=new System.Net.Sockets.TcpClient();quiet.Connect(lan,service.Port);}
            Thread.Sleep(1500);
            check(!warned && !service.Log.Any(l=>l.Contains(L10n.T("SyncLogTlsFailed"))),"A connection dropped before the handshake ends is neither counted nor logged as a certificate failure");
            for(int i=0;i<3;i++){using var raw=new System.Net.Sockets.TcpClient();raw.Connect(lan,service.Port);raw.GetStream().Write(Encoding.ASCII.GetBytes("GET / HTTP/1.1\r\nHost: x\r\n\r\n"));try{raw.GetStream().Read(new byte[16]);}catch(IOException){}}
            var until=DateTime.UtcNow.AddSeconds(10);while(!warned&&DateTime.UtcNow<until)Thread.Sleep(50);
            check(warned && service.Log.Any(l=>l.Contains(L10n.T("SyncLogTlsFailed"))),"Three failed TLS handshakes from the network raise the certificate-trust warning and show in the log");
        }
        LinkChecks.Run(root,service,check);
        // A video's preview picture travels with the note and survives every copy the app makes of an attachment.
        var clip=new Attachment { Name="clip.mp4",MediaType="video/mp4",Key=new byte[32],Sha256=new byte[32],Thumb=[1,2,3] };
        check(SyncMerge.Clone(new Note { Attachments=[clip] }).Attachments[0].Thumb!.SequenceEqual(clip.Thumb!) && clip.IsVideo,"The thumbnail of a video is kept when a note is cloned for sync");
        check(!host.Book.Notes.Any(n=>n.Title.Contains("conflict copy") && (n.Text.StartsWith("typing")||n.Text.StartsWith("p"))) && host.Book.Notes.Count(n=>n.Text=="phone after a stale counter")==1,"Fast typing, and revision counters that equal or trail the PC's, land in the one note, not as conflict copies");
    }
}
