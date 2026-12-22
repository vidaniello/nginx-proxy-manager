# Backlog del fork

Modifiche da fare in questo fork. Le note sul codice si riferiscono alla 2.17.1.

## 1. Certificati custom: rinominare e aggiornare quelli esistenti

Oggi il nome di un certificato custom si può dare solo alla creazione. Per sostituirne uno in scadenza dall'interfaccia bisogna crearne un altro e riassociare a mano tutti i servizi che lo usano.

**Richiesta**

- Rinominare un certificato custom già creato.
- Aggiornare i file di un certificato esistente (certificato, chiave, intermedio): i servizi associati restano associati e usano subito quello nuovo.

**Cosa c'è già**

- `POST /api/nginx/certificates/{id}/upload` accetta già un certificato esistente (`upload` in `backend/internal/certificate.js`): controlla che chiave e certificato corrispondano e riscrive i file in `/data/custom_ssl/npm-<id>/`. Il percorso dipende solo dall'id, quindi le associazioni non cambiano.
- L'interfaccia non lo usa per gli esistenti: `frontend/src/modals/CustomCertificateModal.tsx` crea sempre un certificato nuovo e il menu della tabella (`frontend/src/pages/Certificates/Table.tsx`) non ha "Modifica".

**Cosa manca**

- **Ricaricare nginx dopo l'upload**: oggi `upload` scrive i file ma non ricarica, quindi nginx continua a servire il certificato vecchio fino al ricaricamento successivo. Prima di ricaricare serve `nginx -t`, con ritorno ai file precedenti se fallisce.
- **Rinomina**: `update` esiste nel codice interno, ma nessuna rotta lo espone. Serve una rotta (es. `PUT /api/nginx/certificates/{id}`) con il suo schema, che accetti solo il nome.
- **Certificato intermedio**: se il nuovo upload non lo contiene, resta quello vecchio, che può non corrispondere. L'interfaccia deve permettere di sostituirlo o toglierlo.
- **Interfaccia**: voce "Modifica" per i certificati custom, con nome e file facoltativi; mostrare scadenza e domini di quello attuale, e avvisare se il nuovo non copre i domini dei servizi che lo usano.
- **Chiave privata nei log**: `writeCustomCert` scrive nel log l'intero oggetto del certificato, chiave privata compresa. Da correggere insieme, perché gli aggiornamenti diventeranno frequenti.

## 2. Cartelle per organizzare host e stream

Proxy host, redirection host, stream e 404 host sono elenchi piatti: con molti elementi diventano difficili da gestire. Servono cartelle annidabili.

**Richiesta**

- Creare, rinominare, spostare ed eliminare cartelle, anche dentro altre cartelle.
- Spostare gli elementi tra le cartelle.

**Cosa c'è già**: niente nel database né nell'interfaccia. Ogni tipo ha una sua tabella in `frontend/src/pages/Nginx/*/Table.tsx`.

**Da decidere**

- Cartelle separate per ogni tipo, oppure un solo albero comune (es. una cartella per progetto con i suoi proxy host e stream).
- Se includere anche certificati e liste d'accesso.
- Cosa succede eliminando una cartella non vuota. Proposta: gli elementi salgono alla cartella superiore, mai eliminati.
- Cartelle comuni a tutti o per utente: chi vede solo i propri elementi non deve scoprire dalle cartelle quelli degli altri.
- Ordine manuale o solo alfabetico; ricerca in tutte le cartelle; ricordare quali sono aperte.

**Vincoli**

- Le cartelle sono solo organizzazione: non devono cambiare la configurazione di nginx.
- Migrazione nuova e compatibile con SQLite, MySQL/MariaDB e Postgres; nell'API solo campi aggiuntivi e facoltativi.

## 3. Associare un IP esterno a ogni servizio

> **Da ragionare a fondo prima di scrivere codice.** Qui ci sono solo il problema e le strade possibili, non una scelta.

Uno dei limiti maggiori di NPM: per un proxy host, uno stream o un altro servizio non si può scegliere su quale IP esterno deve rispondere.

**Perché oggi non si può**

- Le porte si pubblicano nel compose (`IP:porta:porta`). NPM gira dentro il container, non conosce gli IP dell'host e dal frontend non può decidere nulla.
- I template usano solo la porta: `listen 80` e `listen 443 ssl` in `backend/templates/_listen.conf`, `listen <porta>` in `backend/templates/stream.conf`.
- Con la rete bridge Docker traduce l'indirizzo di destinazione: nginx vede l'IP del container, non quello esterno. Se due IP esterni portano alla stessa porta del container, nginx non può distinguerli.

**Cosa permetterebbe**

- Lo stesso dominio, o la stessa porta di uno stream, con destinazioni diverse su IP diversi.
- Servizi interni in ascolto solo su un IP interno, senza dipendere solo da una lista d'accesso.

**Strade da valutare**

| Strada | Idea | Dubbi |
|---|---|---|
| Una porta interna per ogni IP | Nel compose `IP1:443:443` e `IP2:443:8443`; in NPM si dichiara che `8443` corrisponde a `IP2:443` | Compose e NPM vanno tenuti allineati; nuove porte richiedono di ricreare il container |
| Rete dell'host | nginx vede gli IP reali e può usare `listen IP:porta` | Meno isolamento, conflitti di porte, non si raggiungono i container per nome |
| macvlan / ipvlan | Il container ha IP propri sulla rete | Più complesso; di norma l'host non raggiunge il container |
| Lettura da Docker | NPM legge le porte pubblicate dal proprio container e propone gli IP nel frontend | Accesso al socket Docker, che equivale a root sull'host; risolve la scoperta, non la distinzione |

La prima e l'ultima si possono combinare. In alternativa al socket, gli IP si possono dichiarare in una variabile d'ambiente o nelle impostazioni.

**Domande aperte**

- NPM deve solo usare le porte già pubblicate, o anche modificarle?
- Come si comportano IPv6, UDP, HTTP/3 e l'IP reale del client in ciascuna strada?
- Un servizio senza IP scelto continua a rispondere su tutti, come oggi? È necessario per non cambiare le installazioni esistenti.
- Il controllo "dominio già in uso" (`isHostnameTaken` in `backend/internal/host.js`) dovrà considerare anche l'IP, e così i conflitti di porta degli stream.
- La verifica HTTP di Let's Encrypt arriva sulla porta 80 dell'IP pubblico: cosa succede se il servizio ascolta solo su un altro IP?
