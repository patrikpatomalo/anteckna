// Vanliga läkemedelsnamn i Sverige. Används bara för att föreslå rättelser, aldrig för att ändra texten själv.
const NAMES = `Alvedon Panodil paracetamol ibuprofen Ipren naproxen diklofenak Voltaren Citodon tramadol morfin oxikodon OxyNorm OxyContin
Oxascand oxazepam diazepam sertralin citalopram escitalopram mirtazapin venlafaxin duloxetin fluoxetin amitriptylin kvetiapin olanzapin
risperidon haloperidol litium lamotrigin valproat karbamazepin levetiracetam gabapentin pregabalin zopiklon zolpidem propiomazin Propavan
hydroxizin Atarax prometazin Lergigan melatonin metylfenidat Concerta lisdexamfetamin Elvanse metoprolol Seloken bisoprolol atenolol propranolol
amlodipin felodipin enalapril ramipril losartan kandesartan valsartan spironolakton furosemid Furix hydroklortiazid bendroflumetiazid
atorvastatin simvastatin rosuvastatin ezetimib acetylsalicylsyra Trombyl klopidogrel tikagrelor warfarin apixaban Eliquis rivaroxaban Xarelto
dabigatran Pradaxa dalteparin Fragmin tinzaparin Innohep enoxaparin Klexane digoxin amiodaron metformin insulin empagliflozin Jardiance
dapagliflozin Forxiga semaglutid Ozempic liraglutid sitagliptin glimepirid levotyroxin Levaxin prednisolon betametason Betapred
hydrokortison omeprazol esomeprazol pantoprazol lansoprazol loperamid Movicol laktulos Cilaxoral ondansetron metoklopramid
Primperan penicillin fenoximetylpenicillin Kåvepenin amoxicillin flukloxacillin Heracillin pivmecillinam Selexid nitrofurantoin Furadantin
ciprofloxacin trimetoprim doxycyklin klindamycin Dalacin cefadroxil cefotaxim erytromycin azitromycin metronidazol Flagyl aciklovir
valaciklovir flukonazol salbutamol Ventoline terbutalin Bricanyl budesonid Pulmicort Symbicort formoterol salmeterol tiotropium Spiriva
montelukast desloratadin Aerius loratadin cetirizin sumatriptan rizatriptan Imigran topiramat alendronat Kalcipos kobalamin
Behepan Duroferon levodopa Madopark donepezil memantin rivastigmin metotrexat adalimumab tamsulosin finasterid solifenacin mirabegron
östradiol allopurinol kolkicin nitroglycerin`.split(/\s+/);

// Riktiga svenska ord som liknar ett läkemedel. Framtagna genom att köra hela den svenska rättstavningsordlistan.
const REAL_WORDS = new Set(`acetylsalicylsyraerna acetylsalicylsyre acetylsalicylsyrea acetylsalicylsyrear acetylsalicylsyreen acetylsalicylsyreer acetylsalicylsyreerna acetylsalicylsyreet acetylsalicylsyren acetylsalicylsyres altareen altaren alvesson asklövar asklöver aspirina barbarin barrfrin behängan bekämpan bergiga bergigar bergigen bergign berlocken beträdd beväpnan bollträen bollträn borttaren bosattan brickan calypsos cancera celldöden celloen centralen centraln coltanen concertina concertinaa cyklon cyklonn dalmasen datataks dementin diglossin dioxid dioxidn dioxin dioxina dioxinn dioxins dollaren drömbild elddansen elddanser elddanset elixirs elloken emigrant farfaren farfarn figurriks filigran filigrann flagell flagig flaxiga flexan folkliga folksaga folksagaa folkskygga formiga formliga formmässiga formsya fornstiga fortareen fortaren fotareen fotaren fragil fragment frasiga frissiga fräsiga furies furirs furiös furiöss färgiga färgigar färgigen färgign färsiga fåordiga fåraktiga fåriga följareen följaren förbygga förbyggaa förebygga förebyggaa föreligga föreliggaa föreviga förevigaa förklinga förklingaa förknippa förknippaa förkrigs förkrigsa förkrigss förkyla förkylaa förliga förmöteer förmöteerna försiggå försiggåa försitta försittaa försyna försäga försägaa försåga försågaa förtiga förtigaa golfareen golfaren gällocken hatattacks hemlocken herrligan hivvaccin hivvaccinn hottareen hottaren hydrokortisonerna hydroxiden hydroxidn hypoxin hålaren hållareen hållaren hållbaren hårfin hårfinn hönseria hönserna imiteran immigrant immigranta immigrantn immigrants immigreran inreen insulärn isblocken jippien jippoen joxiga jönserna kalasfin kalasfinn kalcedon kalcedonn kalciums kalikås kallprat kallsinnes kallsjön kallstartan kallsups kallsynas kameltå kapprocken kasinos katarakt katarakts killkusin killkusinn klippös kläckan kofferta kokserna kollision kollisionn komserna konaerna koncept koncepta konceptar konceptn koncepts koncern koncerna koncernar koncernn koncerns konfekta konselja konsert konserta konsertant konsertar konserten konserter konsertera konserteraa konsertet konserthall konsertn konserts konsertsal konserv konserva konservar konservn konservs konsta konstarta konsterna konstra konstraa konsulta konsultaa kontenta kontentaa kontera konteraa konventa korserna korsetta korsörta krisperioden källsjös kåsera kåseraa kåseria könsakta könscella könsmärka könsmärkaa könsorda könstesta könstestaa körsätta ladulås laktos laktoss leksand lerfickan lergatan lergrytan lerhyddan leriga lerigar lerigen lerign lermyllan lerpipan leveropa literbuteljn lortan lovarta lovartar lovarten lovartn luktlös luktlöss lärodoma läsarta läsartar läsarten läsartn läxade lösfittan löstan madonnaar maktlös maktlöss margarin margarinn matvraks megatonen mellantid mellantidn mellanting mellanton mellantonen mellantonn mementon meticillin meticillinn metylfenidaterna minigran minigrann mossarta mossartar mossarten mossartn målareen målaren måltalen måsarta måsartar måsarten måsartn mörksugga mörksuggaa mörksyna nappboxen nappboxer nappboxet nappboxn nattrocken nitroglycerinerna oftareen oftaren oljaren oxymoron oxymoronn ozeloten paradoxa parallaxa parataxa polareen polaren policyn pollareen pollaren poolbaren pooltaken popikon popikonn postareen postaren premieran primära primärar primären primärn propan propana propanar propanen propann proppaen proppan propsan provan prövan pärllöken rockkonserta rostaren röstareen röstaren safarin saltareen saltaren saltöken saltökenn satyriskn seldonen selektiv seloten semantik semantikn seraljn shellacken sidodörrn simbyxor simbyxora simbyxoret simbyxorn simbyxors simkort själlösen skonerta sloken slöken smäleken smålöken snittoddsn snäpplocken sofflocken soliden solider solidet solkysstn solliden solparen solpuder soltaken soltiden soltider soltidet soppkön sotaren spelorreen spelorren spelåren spillon steklöken stenöken stenökenn svettlöken symbiont sytråden säldöden sälflocken säljkurs säljkurss sälkötten sättlöken sättlöker sättlöket taktlös taktlöss tallveden tolkaren tonserna tonsätta trampbil trombin trombina trombinn trombins trosbild trälocken tältareen tältaren töltaen vaccin vaccinn vaktareen vaktaren valarta valartar valarten valartn valbaren valfrin valkareen valkaren vallareen vallaren vallbrott vallfarta vallfartar vallfarten vallgatan vallprov vallprova vallprovar vallprovet vallprovn vallprovs valsara valsarar valsarn valtalen vararen vararn varfören varförn varggrin varggrinn varnareen varnaren varnarn vasastan vaxartad vaxartadn vetareen vetaren villfaren villfarenn viltarten viltartn voljären voltaar voltaen voltaer voltaet voltaire voltan voltar volten voltigeen voltigen voltsen väktareen väktaren väljareen väljaren vältaen vågtalen våldtaen våldtagen våldtagenn vållaen vålnaden vårdaren vårfin vårfinn vårtaen vårtalen vårturen våtåren völvaen wallerius wattareen wattaren yppaen yttreen yttren zeloten älvdansa älvdansen älvdanser älvdanset älvdansn ärgiga ärgigar ärgigen ärgign öltappen`.split(' '));

// Skriv om till ungefär hur ordet låter, så att "metoprolål" hamnar nära "metoprolol".
function sound(w) {
  return w.toLowerCase().normalize('NFC').replace(/å/g, 'o').replace(/ä/g, 'e').replace(/ö/g, 'o').replace(/ph/g, 'f').replace(/x/g, 'ks')
    .replace(/c(?=[eiy])/g, 's').replace(/[cq]/g, 'k').replace(/z/g, 's').replace(/w/g, 'v').replace(/y/g, 'i').replace(/j/g, 'i')
    .replace(/[^a-z]/g, '').replace(/(.)\1+/g, '$1');
}
function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] !== b[j - 1]));
      if (cur[j] < low) low = cur[j];
    }
    if (low > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
const LIST = NAMES.map((name) => ({ name, s: sound(name) }));
const KNOWN = new Set(NAMES.map((n) => n.toLowerCase()));

function match(word) {
  const low = word.toLowerCase();
  if (low.length < 6 || KNOWN.has(low) || REAL_WORDS.has(low)) return null;
  // Böjningar av ett känt namn, som "metoprololet", är inte fel.
  for (const k of KNOWN) if (low.startsWith(k) && /^(s|n|t|en|et|ens|ets|er)$/.test(low.slice(k.length))) return null;
  const s = sound(word);
  let best = null, bestD = 99, tie = false;
  for (const x of LIST) {
    const max = Math.max(1, Math.floor(Math.max(s.length, x.s.length) * 0.25));
    const d = distance(s, x.s, max);
    if (d > max) continue;
    if (d < bestD) { best = x.name; bestD = d; tie = false; } else if (d === bestD) tie = true;
  }
  return best && !tie ? best : null;
}

// Returnerar [{ found, name }] för ord som liknar ett läkemedel men är felstavade.
export function suggest(text) {
  const words = [...text.matchAll(/[\p{L}]+/gu)].map((m) => ({ w: m[0], i: m.index }));
  const out = [], seen = new Set();
  for (let i = 0; i < words.length; i++) {
    let found = words[i].w, name = match(found);
    if (!name && i + 1 < words.length && words[i + 1].i - words[i].i - words[i].w.length <= 4) {
      // Namnet kan ha delats i två ord: "Summa tripdan".
      const two = text.slice(words[i].i, words[i + 1].i + words[i + 1].w.length);
      if (words[i].w.length >= 3 && words[i + 1].w.length >= 3 && !/[.!?,\n]/.test(two.replace('(?)', ''))) {
        const both = sound(words[i].w + words[i + 1].w);
        const hit = LIST.find((x) => x.s.length >= 8 && distance(both, x.s, 2) <= 2);
        if (hit && !KNOWN.has(words[i].w.toLowerCase()) && !KNOWN.has(words[i + 1].w.toLowerCase())) { found = two; name = hit.name; }
      }
    }
    if (name && !seen.has(found.toLowerCase())) { seen.add(found.toLowerCase()); out.push({ found, name }); }
  }
  return out;
}
export { match };
