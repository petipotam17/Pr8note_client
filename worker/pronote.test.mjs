import assert from 'node:assert/strict'
import test from 'node:test'
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import {
  describePronoteError,
  discoverPronoteCandidates,
  dumpPronoteConnection,
  entLoginForm,
  entryCandidates,
  fetchSchoolData,
  md5Hex,
  normalizePronoteUrl,
  openPronoteSession,
  parseStartAttributes,
  PronoteError,
  readEntryPage,
  readSchoolData,
  restorePronoteConnection,
} from './pronote.js'
import { CookieJar, loginToMonlycee } from './index.js'

/* ------------------------------------------------------------------ */
/* Petit serveur PRONOTE de test                                      */
/* ------------------------------------------------------------------ */

const md5Buffer = (value) => createHash('md5').update(value).digest()
const sha256Hex = (value) => createHash('sha256').update(value).digest('hex').toUpperCase()

// Les clés passées ici sont déjà des digests MD5 de 16 octets.
function encrypt(key, iv, data) {
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  return Buffer.concat([cipher.update(data), cipher.final()])
}

function decrypt(key, iv, data) {
  const decipher = createDecipheriv('aes-128-cbc', key, iv)
  return Buffer.concat([decipher.update(data), decipher.final()])
}

function hex(value) {
  return Buffer.from(value, 'utf8').toString('hex')
}

function compressRequest(json) {
  return deflateRawSync(Buffer.from(hex(json), 'utf8'))
}

function decompressResponse(json) {
  return deflateRawSync(Buffer.from(json, 'utf8'))
}

function createFakePronote(options = {}) {
  const loginKey = md5Buffer(sha256Hex('secret-ent'))
  // Chaîne non hexadécimale : force le mode « challenge brut » des serveurs 2026.
  const challengePlain = options.challengeMode === 'legacy' ? 'challenge-2024' : 'challenge-2026'
  const cleValues = Array.from({ length: 32 }, (_, index) => 10 + index)
  const cleText = cleValues.join(',')

  let sessionIv = Buffer.alloc(16)
  let sessionKey = md5Buffer('')
  let expectedOrder = 1
  let firstRequest = true
  let authenticated = false

  const label = (date) =>
    `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}/${date.getFullYear()}`
  const midnight = new Date()
  midnight.setHours(0, 0, 0, 0)
  const shifted = (days) => {
    const date = new Date(midnight)
    date.setDate(date.getDate() + days)
    return label(date)
  }
  const firstMonday = new Date(midnight)
  firstMonday.setDate(firstMonday.getDate() - ((firstMonday.getDay() + 6) % 7) - 56)

  const weekNumber = (() => {
    const diff = Math.floor((Date.now() - firstMonday.getTime()) / 86_400_000)
    return 1 + Math.floor(diff / 7)
  })()

  // Trois trimestres autour d'aujourd'hui : le trimestre 2 est toujours la
  // période courante, et chaque trimestre a ses propres notes.
  const periods = {
    data: {
      General: {
        PremierLundi: { V: label(firstMonday) },
        versionPN: '2025.2.0',
        ListePeriodes: [
          {
            N: 'p1',
            L: 'Trimestre 1',
            dateDebut: { V: shifted(-100) },
            dateFin: { V: shifted(-31) },
          },
          {
            N: 'p2',
            L: 'Trimestre 2',
            dateDebut: { V: shifted(-30) },
            dateFin: { V: shifted(30) },
          },
          {
            N: 'p3',
            L: 'Trimestre 3',
            dateDebut: { V: shifted(31) },
            dateFin: { V: shifted(120) },
          },
        ],
      },
      identifiantNav: 'nav-test',
    },
  }

  const parameters = {
    data: {
      ressource: {
        N: 'eleve-1',
        L: 'Élève Test',
        classeDEleve: { L: 'Première 4' },
        Etablissement: { V: { L: 'Lycée de Test' } },
      },
      listeOnglets: [{ G: 198 }, { G: 16 }, { G: 88 }, { G: 19 }, { G: 131 }],
      listeOngletsPourPeriodes: [],
    },
  }

  // Les moyennes de matière diffèrent volontairement de la note listée pour
  // vérifier que le client affiche la moyenne officielle PRONOTE.
  const periodGrades = {
    'Trimestre 1': { note: '9,5', coefficient: '1', classAverage: '11,5', subjectAverage: '10,2' },
    'Trimestre 2': { note: '15,5', coefficient: '2', classAverage: '12,5', subjectAverage: '15,5' },
    'Trimestre 3': { note: '18', coefficient: '3', classAverage: '13,5', subjectAverage: '17,2' },
  }

  const gradesFor = (periodName) => {
    const periodGrade = periodGrades[periodName] ?? periodGrades['Trimestre 2']
    return {
      data: {
        listeDevoirs: {
          V: [
            {
              N: `g-${periodName}`,
              note: { V: periodGrade.note },
              bareme: { V: '20' },
              coefficient: periodGrade.coefficient,
              date: { V: '10/11/2026' },
              service: { N: 'm1', L: 'Mathématiques' },
              moyenne: { V: periodGrade.classAverage },
              commentaire: `DS ${periodName}`,
            },
          ],
        },
        listeServices: {
          V: [
            {
              N: 'm1',
              L: 'Mathématiques',
              moyEleve: { V: periodGrade.subjectAverage },
              moyClasse: { V: periodGrade.classAverage },
              baremeMoyEleve: { V: '20' },
              coefficient: '4',
            },
          ],
        },
        moyGenerale: { V: periodGrade.subjectAverage },
        moyGeneraleClasse: { V: periodGrade.classAverage },
      },
    }
  }

  const today = new Date()
  const todayLabel = `${String(today.getDate()).padStart(2, '0')}/${String(today.getMonth() + 1).padStart(2, '0')}/${today.getFullYear()}`
  const lesson = {
    N: 'cours-1',
    DateDuCours: { V: `${todayLabel} 08:00:00` },
    DateDuCoursFin: { V: `${todayLabel} 09:55:00` },
    estat: '',
    duree: 2,
    ListeContenus: {
      V: [
        { G: 16, N: 'm1', L: 'Mathématiques' },
        { G: 3, L: 'Mme Test' },
        { G: 17, L: 'B204' },
      ],
    },
  }

  const responses = {
    FonctionParametres: periods,
    ParametresUtilisateur: parameters,
    DernieresNotes: null,
    PageEmploiDuTemps: { data: { ListeCours: [lesson] } },
    PageCahierDeTexte: {
      data: {
        ListeTravauxAFaire: {
          V: [
            {
              N: 'hw-1',
              Matiere: { N: 'm1', L: 'Mathématiques' },
              descriptif: { V: '<p>Exercices 1 à 3</p>' },
              PourLe: { V: '26/11/2026' },
              TAFFait: false,
              duree: 30,
            },
          ],
        },
      },
    },
    PagePresence: {
      data: {
        listeAbsences: {
          V: [
            {
              G: 13,
              N: 'abs-1',
              dateDebut: { V: '20/11/2026 08:00:00' },
              dateFin: { V: '20/11/2026 10:00:00' },
              justifie: false,
              NbrHeures: '2h00',
              listeMotifs: { V: [{ L: 'Maladie' }] },
            },
            {
              G: 14,
              N: 'ret-1',
              date: { V: '18/11/2026 08:10:00' },
              duree: 10,
              justifie: true,
              justification: 'Transports',
              listeMotifs: { V: [{ L: 'Transports' }] },
            },
          ],
        },
      },
    },
    ListeMessagerie: {
      data: {
        listeMessagerie: {
          V: [
            {
              N: 'd-1',
              objet: 'Sortie pédagogique',
              initiateur: 'Mme Test',
              nbNonLus: 1,
              ferme: false,
              profondeur: 0,
              estUneDiscussion: true,
              listePossessionsMessages: { V: [{ N: 'pos-1' }] },
            },
          ],
        },
      },
    },
    ListeMessages: {
      data: {
        listeMessages: {
          V: [
            {
              N: 'msg-1',
              emetteur: false,
              public_gauche: 'Mme Test',
              contenu: { V: 'Pensez au formulaire.' },
              date: { V: '22/11/2026 10:00:00' },
              lu: true,
            },
            {
              N: 'msg-2',
              emetteur: true,
              contenu: { V: 'C’est noté, merci.' },
              date: { V: '22/11/2026 10:05:00' },
              lu: true,
            },
          ],
        },
      },
    },
    PageActualites: {
      data: {
        listeModesAff: [
          {
            listeActualites: {
              V: [
                {
                  N: 'news-1',
                  L: 'Forum des métiers',
                  auteur: 'La direction',
                  dateCreation: { V: '21/11/2026 09:00:00' },
                  nature: 'Orientation',
                  lue: false,
                },
              ],
            },
          },
        ],
      },
    },
  }

  const startPage = `<!doctype html><html><body onload="try { Start ({h:'4242',CrA:true,CoA:true,a:6,e:'eleve.demo',f:'secret-ent'}) } catch (e) { messageErreur (e) }">
        <span>PRONOTE 2025.2.0</span></body></html>`
  const htmlPage = (body, status = 200) =>
    new Response(body, { status, headers: { 'Content-Type': 'text/html' } })

  const log = []
  const loginPageHtml =
    '<!doctype html><html><body><form method="post" action="/realms/login">' +
    '<input type="hidden" name="execution" value="jeton-ent">' +
    '<input name="username" type="text"><input name="password" type="password">' +
    '</form></body></html>'

  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input)
    log.push({
      url: url.toString(),
      method: String(init.method || 'GET').toUpperCase(),
      body: String(init.body ?? ''),
    })

    // ENT MonLycée (Keycloak) : PRONOTE délègue l'authentification ici.
    if (url.hostname === 'psn.monlycee.net') {
      if (options.entry !== 'ent-login') return new Response('', { status: 404 })
      if (url.pathname === '/realms/auth') return htmlPage(loginPageHtml)
      if (url.pathname === '/realms/login') {
        assert.equal(init.method, 'POST')
        const body = new URLSearchParams(String(init.body))
        if (body.get('username') !== 'eleve.demo' || body.get('password') !== 'mot-de-passe-ent') {
          return htmlPage(loginPageHtml)
        }
        assert.equal(body.get('execution'), 'jeton-ent')
        return htmlPage(
          '<!doctype html><html><head><meta http-equiv="refresh" content="0; url=https://lycee.index-education.net/pronote/eleve.html?ent=ok"></head></html>',
        )
      }
      return new Response('', { status: 404 })
    }

    if (url.pathname.endsWith('eleve.html')) {
      if (options.entry === 'ent-login' && !url.searchParams.has('ent')) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://psn.monlycee.net/realms/auth?service=pronote' },
        })
      }
      if (options.entry === 'alias' && url.hostname.startsWith('lycee.')) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://www.index-education.net/pronote/eleve.html?alias=1' },
        })
      }
      if (options.access === 'forbidden') {
        return new Response('Accès refusé', { status: 403 })
      }
      if (options.access === 'login') {
        return htmlPage(
          '<!doctype html><html><body><form><label>Identifiant</label><input type="password"></form></body></html>',
        )
      }
      if (options.access === 'page') {
        return htmlPage(
          '<!doctype html><html><head><title>PRONOTE</title></head><body>Service momentanément indisponible.</body></html>',
        )
      }
      // Deux entrées d'ENT : redirection JavaScript puis formulaire SSO
      // auto-posté, avant d'atteindre la page de l'Espace élève.
      if (options.entry === 'meta' && !url.searchParams.has('step')) {
        return htmlPage(
          '<!doctype html><html><head><meta http-equiv="refresh" content="0; url=eleve.html?step=1"></head></html>',
        )
      }
      if (options.entry === 'sso' && !url.searchParams.has('sso')) {
        return htmlPage(
          '<!doctype html><html><body><form method="post" action="/pronote/sso"><input type="hidden" name="SAMLResponse" value="jeton-test"></form></body></html>',
        )
      }
      return htmlPage(startPage)
    }

    if (url.pathname.endsWith('/sso')) {
      assert.equal(init.method, 'POST')
      assert.equal(String(init.body), 'SAMLResponse=jeton-test')
      return htmlPage(startPage)
    }

    // Autres chemins (racine /pronote/) : page neutre sans bloc Start.
    if (init.method !== 'POST') {
      return htmlPage('<!doctype html><html><body>Accueil PRONOTE</body></html>')
    }

    assert.equal(init.method, 'POST')
    const envelope = JSON.parse(init.body)
    assert.equal(envelope.session, 4242)
    assert.equal(envelope.id !== undefined, true, 'nouvelle enveloppe attendue')

    const requestIv = firstRequest ? Buffer.alloc(16) : sessionIv
    const order = decrypt(sessionKey, requestIv, Buffer.from(envelope.no, 'hex')).toString()
    assert.equal(Number(order), expectedOrder, 'numéro d’ordre PRONOTE')
    expectedOrder += 2

    const clear = inflateRawSync(
      decrypt(sessionKey, requestIv, Buffer.from(envelope.dataSec, 'hex')),
    ).toString('utf8')
    const payload = JSON.parse(Buffer.from(clear, 'hex').toString('utf8'))

    if (firstRequest) {
      sessionIv = md5Buffer(Buffer.from(payload.data.Uuid, 'base64'))
      firstRequest = false
    }

    let responsePayload
    if (envelope.id === 'FonctionParametres') {
      responsePayload = responses.FonctionParametres
    } else if (envelope.id === 'Identification') {
      assert.equal(payload.data.identifiant, 'eleve.demo')
      assert.equal(payload.data.pourENT, true)
      // Les serveurs actuels renvoient un challenge brut, que le client
      // ré-chiffre directement. Les anciens l'envoient chiffré et entrelacé
      // avec des caractères aléatoires, à déchiffrer puis désentrelacer.
      const challenge =
        options.challengeMode === 'legacy'
          ? encrypt(
              loginKey,
              sessionIv,
              Buffer.from(
                Array.from(challengePlain)
                  .map((character) => `${character}x`)
                  .join(''),
                'utf8',
              ),
            ).toString('hex')
          : challengePlain
      responsePayload = {
        data: { challenge, modeCompLog: 0, modeCompMdp: 0 },
      }
    } else if (envelope.id === 'Authentification') {
      const answer = decrypt(
        loginKey,
        sessionIv,
        Buffer.from(payload.data.challenge, 'hex'),
      ).toString()
      assert.equal(answer, challengePlain)
      const cle = encrypt(loginKey, sessionIv, Buffer.from(cleText, 'utf8')).toString('hex')
      responsePayload = { data: { cle } }
      authenticated = true
    } else {
      assert.equal(authenticated, true)
      if (envelope.id === 'DernieresNotes') {
        responsePayload = gradesFor(payload.data.Periode.L)
      } else if (envelope.id === 'PageEmploiDuTemps') {
        responsePayload =
          payload.data.numeroSemaine === weekNumber
            ? responses.PageEmploiDuTemps
            : { data: { ListeCours: [] } }
      } else {
        responsePayload = responses[envelope.id]
      }
    }

    const compressed = decompressResponse(JSON.stringify(responsePayload))
    const encrypted = encrypt(sessionKey, sessionIv, compressed).toString('hex').toUpperCase()
    if (envelope.id === 'Authentification') sessionKey = md5Buffer(Buffer.from(cleValues))
    return new Response(JSON.stringify({ dataSec: encrypted }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  return { fetchImpl, log }
}

const jar = {
  headerFor: () => '',
  absorb: () => {},
  allowHost: () => {},
}

/* ------------------------------------------------------------------ */
/* Tests                                                              */
/* ------------------------------------------------------------------ */

test('MD5 et numéro d’ordre PRONOTE correspondent aux valeurs connues', () => {
  assert.equal(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e')
  assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72')
})

test('l’adresse PRONOTE est normalisée et les hôtes locaux refusés', () => {
  assert.equal(
    normalizePronoteUrl('0751234A.index-education.net/pronote/'),
    'https://0751234a.index-education.net/pronote/eleve.html',
  )
  // L'élève peut coller le domaine de son lycée, une page personnalisée ou
  // un lien signé : l'adresse est conservée telle quelle.
  assert.equal(
    normalizePronoteUrl('https://pronote.monlycee.net'),
    'https://pronote.monlycee.net/',
  )
  assert.equal(
    normalizePronoteUrl('https://lycee.fr/espaces/eleves'),
    'https://lycee.fr/espaces/eleves',
  )
  assert.equal(
    normalizePronoteUrl('https://lycee.fr/pronote/eleve.html?sso=jeton'),
    'https://lycee.fr/pronote/eleve.html?sso=jeton',
  )
  assert.equal(
    normalizePronoteUrl('http://lycee.fr/pronote/'),
    'https://lycee.fr/pronote/eleve.html',
  )
  assert.equal(normalizePronoteUrl('http://127.0.0.1/pronote/'), null)
  assert.equal(normalizePronoteUrl('https://localhost/pronote/'), null)
})

test('les attributs Start sont lus dans la page PRONOTE', () => {
  const attributes = parseStartAttributes(
    "<body onload=\"try { Start ({h:'4242',CrA:true,CoA:true,a:6,e:'e',f:'f'}) } catch (e) {}\">",
  )
  assert.equal(attributes?.h, '4242')
  assert.equal(attributes?.e, 'e')
  assert.equal(attributes?.CrA, 'true')
})

test('les points d’entrée essaient aussi l’espace parent', () => {
  const candidates = entryCandidates('https://0751234a.index-education.net/pronote/eleve.html')
  assert.ok(
    candidates.includes('https://0751234a.index-education.net/pronote/parent.html'),
    `espace parent absent de ${JSON.stringify(candidates)}`,
  )
  assert.ok(candidates.includes('https://0751234a.index-education.net/pronote/eleve.html'))
})

test('le formulaire de connexion de l’ENT gère CAS et la connexion en deux temps', () => {
  const cas = entLoginForm(
    '<form method="post" action="/cas/login"><input type="hidden" name="_csrf" value="jeton">' +
      '<input name="_username"><input type="password" name="_password">' +
      '<button type="submit" name="_eventId" value="submit">OK</button></form>',
    'https://psn.monlycee.net/cas/login',
    { username: 'eleve.demo', password: 'secret' },
  )
  assert.ok(cas)
  assert.equal(cas.action, 'https://psn.monlycee.net/cas/login')
  const params = new URLSearchParams(cas.body)
  assert.equal(params.get('_username'), 'eleve.demo')
  assert.equal(params.get('_password'), 'secret')
  assert.equal(params.get('_csrf'), 'jeton')
  assert.equal(params.get('_eventId'), 'submit')

  // Connexion en deux temps : l'identifiant seul, puis le mot de passe.
  const firstStep = entLoginForm(
    '<form method="post" action="/login"><input name="username"></form>',
    'https://psn.monlycee.net/login',
    { username: 'eleve.demo', password: 'secret' },
  )
  assert.ok(firstStep)
  assert.equal(firstStep.body, 'username=eleve.demo')

  // Un champ de recherche n'est jamais rempli avec l'identifiant.
  const search = entLoginForm(
    '<form method="post" action="/recherche"><input name="q"></form>',
    'https://psn.monlycee.net/recherche',
    { username: 'eleve.demo', password: 'secret' },
  )
  assert.equal(search, null)
})

test('une session PRONOTE réelle est lue et normalisée', async () => {
  const fake = createFakePronote()
  const school = await fetchSchoolData({
    url: 'https://lycee.index-education.net/pronote/eleve.html',
    jar,
    fetchImpl: fake.fetchImpl,
  })

  assert.equal(school.source, 'pronote')
  assert.equal(school.currentPeriodId, 'T2')
  assert.equal(school.generalAverage, 15.5)
  assert.equal(school.classGeneralAverage, 12.5)

  const maths = school.subjects.find((subject) => subject.id === 'm1')
  assert.ok(maths)
  assert.equal(maths.teacher, 'Mme Test')
  assert.equal(maths.coef, 4)

  // Une note listée par période, et la moyenne officielle de matière de
  // chaque période : l'onglet Notes doit pouvoir basculer sans perdre T1.
  assert.equal(school.periods.length, 3)
  assert.equal(school.grades.length, 3)
  const firstTrimester = school.grades.find((grade) => grade.period === 'T1')
  const secondTrimester = school.grades.find((grade) => grade.period === 'T2')
  assert.equal(firstTrimester?.value, 9.5)
  assert.equal(firstTrimester?.classAvg, 11.5)
  assert.equal(secondTrimester?.value, 15.5)
  assert.equal(secondTrimester?.outOf, 20)
  assert.equal(secondTrimester?.classAvg, 12.5)

  assert.equal(school.averages.length, 3)
  assert.equal(school.averages.find((average) => average.period === 'T1')?.student, 10.2)
  assert.equal(school.averages.find((average) => average.period === 'T2')?.student, 15.5)
  assert.equal(school.averages.find((average) => average.period === 'T3')?.student, 17.2)

  assert.ok(school.lessons.length >= 1)
  const lesson = school.lessons[0]
  const now = new Date()
  const expectedDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  assert.equal(lesson.date, expectedDate)
  assert.equal(lesson.start, '08:00')
  assert.equal(lesson.end, '09:55')
  assert.equal(lesson.room, 'B204')

  assert.equal(school.homework.length, 1)
  assert.equal(school.homework[0].title, 'Exercices 1 à 3')
  assert.equal(school.homework[0].due, '2026-11-26')

  const absence = school.lifeEvents.find((event) => event.type === 'absence')
  assert.equal(absence?.durationHours, 2)
  assert.equal(absence?.justified, false)

  assert.equal(school.threads.length, 1)
  assert.equal(school.threads[0].subject, 'Sortie pédagogique')
  assert.equal(school.threads[0].unread, true)
  assert.equal(school.threads[0].body[0], 'Pensez au formulaire.')
  assert.equal(school.threads[0].replies[0].body, 'C’est noté, merci.')

  assert.equal(school.news.length, 1)
  assert.equal(school.news[0].title, 'Forum des métiers')
  assert.equal(school.student.className, 'Première 4')
})

test('une adresse PRONOTE absente est refusée avant toute requête', async () => {
  let requested = false
  await assert.rejects(
    () =>
      fetchSchoolData({
        url: '   ',
        jar,
        fetchImpl: async () => {
          requested = true
          return new Response('', { status: 200 })
        },
      }),
    (error) => error instanceof PronoteError && error.code === 'PRONOTE_URL',
  )
  assert.equal(requested, false)
})

test('un refus d’accès PRONOTE remonte une erreur générique', async () => {
  const forbidden = createFakePronote({ access: 'forbidden' })
  await assert.rejects(
    () =>
      fetchSchoolData({
        url: 'https://lycee.index-education.net/pronote/eleve.html',
        jar,
        fetchImpl: forbidden.fetchImpl,
      }),
    (error) =>
      error instanceof PronoteError &&
      error.code === 'PRONOTE_ACCESS' &&
      error.stage === 'E5-403' &&
      !/403|index-education|secret-ent/i.test(error.message),
  )

  // Page de connexion PRONOTE au lieu de l'Espace élève : même refus d'accès.
  const loginPage = createFakePronote({ access: 'login' })
  await assert.rejects(
    () =>
      fetchSchoolData({
        url: 'https://lycee.index-education.net/pronote/eleve.html',
        jar,
        fetchImpl: loginPage.fetchImpl,
      }),
    (error) => error instanceof PronoteError && error.code === 'PRONOTE_ACCESS',
  )
})

test('l’ancien format de challenge PRONOTE reste accepté', async () => {
  const fake = createFakePronote({ challengeMode: 'legacy' })
  const school = await fetchSchoolData({
    url: 'https://lycee.index-education.net/pronote/eleve.html',
    jar,
    fetchImpl: fake.fetchImpl,
  })
  assert.equal(school.currentPeriodId, 'T2')
  assert.equal(school.generalAverage, 15.5)
  assert.equal(school.grades.length, 3)
})

test('une page d’entrée avec redirection JavaScript ouvre quand même la session', async () => {
  const fake = createFakePronote({ entry: 'meta' })
  const school = await fetchSchoolData({
    url: 'https://lycee.index-education.net/pronote/eleve.html',
    jar,
    fetchImpl: fake.fetchImpl,
  })
  assert.equal(school.currentPeriodId, 'T2')
  assert.equal(school.averages.length, 3)
})

test('un formulaire SSO auto-posté par l’ENT ramène à PRONOTE', async () => {
  const fake = createFakePronote({ entry: 'sso' })
  const school = await fetchSchoolData({
    url: 'https://lycee.index-education.net/pronote/eleve.html',
    jar,
    fetchImpl: fake.fetchImpl,
  })
  assert.equal(school.grades.length, 3)
  assert.equal(school.student.className, 'Première 4')
})

test('une connexion ENT redemandée à l’ouverture de PRONOTE est rejouée', async () => {
  const fake = createFakePronote({ entry: 'ent-login' })
  const school = await fetchSchoolData({
    url: 'https://lycee.index-education.net/pronote/eleve.html',
    jar,
    fetchImpl: fake.fetchImpl,
    credentials: { username: 'eleve.demo', password: 'mot-de-passe-ent' },
  })

  assert.equal(school.currentPeriodId, 'T2')
  assert.equal(school.generalAverage, 15.5)

  const login = fake.log.find((entry) => entry.url.includes('/realms/login'))
  assert.ok(login, 'le formulaire de l’ENT doit être soumis')
  assert.equal(login.method, 'POST')
  assert.ok(login.body.includes('username=eleve.demo'))
  // Le mot de passe ne doit jamais apparaître dans une URL ni dans un message.
  assert.ok(fake.log.every((entry) => !entry.url.includes('mot-de-passe-ent')))
})

test('sans identifiants, la connexion redemandée par l’ENT reste un refus explicite', async () => {
  const fake = createFakePronote({ entry: 'ent-login' })
  const failure = await fetchSchoolData({
    url: 'https://lycee.index-education.net/pronote/eleve.html',
    jar,
    fetchImpl: fake.fetchImpl,
  }).catch((error) => error)

  assert.ok(failure instanceof PronoteError)
  assert.equal(failure.code, 'PRONOTE_ACCESS')
  // E6 : MonLycée n'a pas transmis la session PRONOTE.
  assert.equal(failure.stage, 'E6')
  assert.match(describePronoteError(failure), / · code E6$/)
  assert.ok(!/mot-de-passe-ent|psn\.monlycee/i.test(describePronoteError(failure)))
})

test('une redirection vers un alias PRONOTE du même domaine est suivie', async () => {
  const fake = createFakePronote({ entry: 'alias' })
  const school = await fetchSchoolData({
    url: 'https://lycee.index-education.net/pronote/eleve.html',
    jar,
    fetchImpl: fake.fetchImpl,
  })
  assert.equal(school.generalAverage, 15.5)
  assert.ok(school.subjects.length >= 1)
})

test('un envoi de formulaire coupé ne condamne pas la session', async () => {
  const url = 'https://lycee.index-education.net/pronote/eleve.html'
  const formPage = `<!doctype html><html><body>
    <form method="post" action="/pronote/49c96cf991000e9a63de">
      <input type="hidden" name="jeton" value="abc" />
    </form>
  </body></html>`
  const startPage =
    `<script>window.Start ({ h: 7, a: 6, e: 'eleve.demo', f: 'mot-de-passe' })</script>`
  let readEntry = 0
  const seen = []
  const fetchImpl = async (input, init = {}) => {
    const method = (init.method || 'GET').toUpperCase()
    const target = new URL(input)
    seen.push(`${method} ${target.pathname}`)
    if (method === 'POST') {
      const failure = new TypeError('fetch failed')
      failure.cause = { code: 'ECONNRESET', message: 'connection reset by peer' }
      throw failure
    }
    if (target.pathname.endsWith('/eleve.html')) {
      readEntry += 1
      return new Response(readEntry === 1 ? formPage : startPage, {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    }
    return new Response('', { status: 404 })
  }

  const page = await readEntryPage(url, new CookieJar(), {
    fetchImpl,
    allowedHosts: new Set(['lycee.index-education.net']),
  })

  assert.equal(page.attributes?.h, '7')
  assert.deepEqual(seen, [
    'GET /pronote/eleve.html',
    // L'envoi est rejoué une fois : une coupure de connexion précède
    // souvent un envoi que le serveur n'a pas traité.
    'POST /pronote/49c96cf991000e9a63de',
    'POST /pronote/49c96cf991000e9a63de',
    // Repli : la même action en GET, puis relecture de l'Espace élève.
    'GET /pronote/49c96cf991000e9a63de',
    'GET /pronote/eleve.html',
  ])
})

test('un formulaire inaccessible ne bloque pas les autres points d’entrée', async () => {
  const url = 'https://lycee.index-education.net/pronote/eleve.html'
  const formPage = `<!doctype html><html><body>
    <form method="post" action="https://sso.index-education.net/pronote/1a47d2c53f32af4eafb7">
      <input type="hidden" name="jeton" value="abc" />
    </form>
  </body></html>`
  const fetchImpl = async (input, init = {}) => {
    if ((init.method || 'GET').toUpperCase() === 'POST') {
      const failure = new TypeError('fetch failed')
      failure.cause = { code: 'ECONNRESET', message: 'connection reset by peer' }
      throw failure
    }
    return new Response(formPage, { status: 200, headers: { 'Content-Type': 'text/html' } })
  }

  // L'échec ne doit plus remonter : la page est rendue pour que
  // openPronoteSession puisse essayer /pronote/, /pronote/parent.html, etc.
  const page = await readEntryPage(url, new CookieJar(), {
    fetchImpl,
    allowedHosts: new Set(['lycee.index-education.net']),
    entryHost: 'lycee.index-education.net',
  })

  assert.equal(page.attributes, null)
  assert.equal(page.response.status, 200)
})

test('une page sans bloc Start demande de vérifier l’adresse PRONOTE', async () => {
  const fake = createFakePronote({ access: 'page' })
  await assert.rejects(
    () =>
      fetchSchoolData({
        url: 'https://lycee.index-education.net/pronote/eleve.html',
        jar,
        fetchImpl: fake.fetchImpl,
      }),
    (error) =>
      error instanceof PronoteError &&
      error.code === 'PRONOTE_PAGE' &&
      error.stage === 'E9' &&
      /adresse PRONOTE/i.test(error.message) &&
      !/index-education|secret-ent/i.test(error.message),
  )
})

/* ------------------------------------------------------------------ */
/* Découverte de l'adresse PRONOTE dans le portail                    */
/* ------------------------------------------------------------------ */

function createFakePortal(pages) {
  const calls = []
  const fetchImpl = async (input) => {
    const url = new URL(input)
    calls.push(url.toString())
    const page = pages[url.toString()] ?? pages[url.pathname]
    if (!page) return new Response('', { status: 404 })
    return new Response(page.body, {
      status: page.status ?? 200,
      headers: { 'Content-Type': page.type ?? 'text/html' },
    })
  }
  return { fetchImpl, calls }
}

test('la découverte garde le lien signé de la tuile PRONOTE', async () => {
  const portal = createFakePortal({
    'https://psn.monlycee.net/': {
      body: `<!doctype html><html><body>
        <a href="https://0751234a.index-education.net/pronote/eleve.html?sso=jeton-signe">
          <span>PRONOTE</span>
        </a>
      </body></html>`,
    },
  })

  const candidates = await discoverPronoteCandidates(jar, portal.fetchImpl)
  assert.equal(
    candidates[0],
    'https://0751234a.index-education.net/pronote/eleve.html?sso=jeton-signe',
  )
  // Une seule page est lue : plus d'exploration du portail.
  assert.equal(portal.calls.length, 1)
})

test('une tuile PRONOTE en image mène au lanceur du portail', async () => {
  const portal = createFakePortal({
    'https://psn.monlycee.net/': {
      body: '<!doctype html><html><body><a href="/sg/app/42"><img src="/assets/pronote.svg" alt=""></a></body></html>',
    },
  })

  const candidates = await discoverPronoteCandidates(jar, portal.fetchImpl)
  assert.equal(candidates[0], 'https://psn.monlycee.net/sg/app/42')
})

test('les liens PRONOTE échappés en JSON sont lus', async () => {
  const portal = createFakePortal({
    'https://psn.monlycee.net/': {
      body:
        '<!doctype html><html><body><script>window.apps=' +
        '{"applications":[{"nom":"PRONOTE","url":"https:\\/\\/0750000x.index-education.net\\/pronote\\/"}]}' +
        '</script></body></html>',
    },
  })

  const candidates = await discoverPronoteCandidates(jar, portal.fetchImpl)
  assert.ok(
    candidates.includes('https://0750000x.index-education.net/pronote/eleve.html'),
    `adresse absente de ${JSON.stringify(candidates)}`,
  )
})

test('le code établissement du portail reconstruit l’adresse PRONOTE', async () => {
  const portal = createFakePortal({
    'https://psn.monlycee.net/': {
      body: '<!doctype html><html><body>Lycée (0751234A) — aucune tuile utile</body></html>',
    },
  })

  const candidates = await discoverPronoteCandidates(jar, portal.fetchImpl)
  assert.deepEqual(candidates, ['https://0751234a.index-education.net/pronote/eleve.html'])
})

test('un second lien PRONOTE n’évince pas l’adresse déduite du RNE', async () => {
  const portal = createFakePortal({
    'https://psn.monlycee.net/': {
      body: `<!doctype html><html><body>
        <a href="https://0751234a.index-education.net/pronote/parent.html">PRONOTE</a>
        <a href="https://www.index-education.com/fr/logiciel-pronote.php">PRONOTE</a>
        <span>Établissement 0751234A</span>
      </body></html>`,
    },
  })

  const candidates = await discoverPronoteCandidates(jar, portal.fetchImpl)
  assert.equal(candidates.length, 2)
  assert.equal(candidates[0], 'https://0751234a.index-education.net/pronote/parent.html')
  assert.equal(candidates[1], 'https://0751234a.index-education.net/pronote/eleve.html')
})

test('un RNE fourni par l’identité suffit, sans tuile', async () => {
  const portal = createFakePortal({
    'https://psn.monlycee.net/': { body: '<!doctype html><html><body>Portail</body></html>' },
  })

  const candidates = await discoverPronoteCandidates(jar, portal.fetchImpl, '0759999Z')
  assert.deepEqual(candidates, ['https://0759999z.index-education.net/pronote/eleve.html'])
})

test('le bloc Start est lu même avec des accolades dans une valeur', () => {
  const attributes = parseStartAttributes(
    `<script>window.Start (\n { h: 4242, a: 6, e: 'eleve.demo', f: 'mot}de{passe', CrA: true }\n)</script>`,
  )
  assert.equal(attributes?.h, '4242')
  assert.equal(attributes?.a, '6')
  assert.equal(attributes?.f, 'mot}de{passe')
})

test('le budget de requêtes s’arrête avant la limite de l’hébergeur', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response('', { status: 200 })
  }

  await assert.rejects(
    () =>
      openPronoteSession({
        url: 'https://0782567s.index-education.net/pronote/eleve.html',
        jar,
        fetchImpl,
        budget: { used: 0, max: 0 },
      }),
    (error) => {
      assert.ok(error instanceof PronoteError)
      assert.equal(error.stage, 'W7')
      return true
    },
  )
  // Aucune requête n’est partie : le plafond est respecté avant l’appel.
  assert.equal(calls, 0)
})

test('une session ouverte se reprend dans une invocation neuve', async () => {
  const fake = createFakePronote()
  const firstJar = new CookieJar()
  const connection = await openPronoteSession({
    url: 'https://lycee.index-education.net/pronote/eleve.html',
    jar: firstJar,
    fetchImpl: fake.fetchImpl,
  })

  // Ce qui traverse la frontière entre les deux invocations : les clés
  // dérivées, le compteur d'ordre et les paramètres, rien de la page.
  const state = JSON.parse(JSON.stringify(dumpPronoteConnection(connection)))
  assert.equal(state.session.attributes.f, undefined, 'le jeton ENT ne doit pas être stocké')
  assert.equal(state.session.attributes.e, undefined, 'l’identifiant ne doit pas être stocké')

  const secondJar = new CookieJar()
  for (const [key, cookie] of firstJar.cookies) secondJar.cookies.set(key, cookie)
  const restored = restorePronoteConnection(state, { jar: secondJar, fetchImpl: fake.fetchImpl })
  const school = await readSchoolData(restored)

  // La session reprend sans se reconnecter : le serveur refuse un ordre ou
  // une clé faux, donc ces données prouvent que l'état est complet.
  assert.equal(school.source, 'pronote')
  assert.equal(school.currentPeriodId, 'T2')
  assert.equal(school.generalAverage, 15.5)
  assert.ok(school.grades.length >= 1)
})

test('une adresse connue ouvre la session sans mordre sur la marge', async () => {
  const fake = createFakePronote()
  const budget = { used: 0, max: 19 }
  await openPronoteSession({
    url: 'https://lycee.index-education.net/pronote/eleve.html',
    jar: new CookieJar(),
    fetchImpl: fake.fetchImpl,
    budget,
    maxCandidates: 1,
  })
  // Une lecture de la page d'entrée, puis les requêtes d'ouverture : une
  // poignée sur les 19 de l'invocation, le reste couvre les réessais réseau.
  assert.ok(budget.used >= 3 && budget.used <= 6, `requêtes consommées : ${budget.used}`)
  assert.ok(budget.max - budget.used >= 12, `marge insuffisante : ${budget.max - budget.used}`)
})

test('une adresse connue ne paie qu’un seul essai d’entrée', async () => {
  const seen = []
  const budget = { used: 0, max: 19 }
  const fetchImpl = async (url, init = {}) => {
    seen.push(`${(init.method || 'GET').toUpperCase()} ${new URL(url).pathname}`)
    // Page sans bloc Start : l'adresse ne mène pas à l'Espace élève.
    return new Response('<!doctype html><html><body>Accueil</body></html>', { status: 200 })
  }

  await assert.rejects(
    () =>
      openPronoteSession({
        url: 'https://lycee.index-education.net/pronote/eleve.html',
        jar: new CookieJar(),
        fetchImpl,
        budget,
        maxCandidates: 1,
      }),
    (error) => error instanceof PronoteError && error.stage === 'E9',
  )

  // Les adresses voisines (parent.html, /pronote/) ne sont pas essayées : un
  // réessai réseau doit encore tenir sous la limite, au lieu de finir en W7.
  assert.ok(seen.length >= 1 && seen.length <= 2, seen.join(', '))
  assert.ok(seen.every((call) => call === 'GET /pronote/eleve.html'), seen.join(', '))
  assert.ok(budget.used <= 3, `requêtes consommées : ${budget.used}`)
})

test('un réessai réseau tient encore sous la limite de l’invocation', async () => {
  const fake = createFakePronote()
  let failures = 0
  const flaky = async (url, init) => {
    if (failures === 0) {
      failures += 1
      const error = new TypeError('fetch failed')
      error.cause = { code: 'ECONNRESET', message: 'connection reset by peer' }
      throw error
    }
    return fake.fetchImpl(url, init)
  }
  const budget = { used: 0, max: 19 }

  await openPronoteSession({
    url: 'https://lycee.index-education.net/pronote/eleve.html',
    jar: new CookieJar(),
    fetchImpl: flaky,
    budget,
    maxCandidates: 1,
  })

  // Quelques requêtes utiles plus le réessai : la limite de 19 reste loin,
  // donc une coupure passagère ne se transforme plus en W7.
  assert.ok(budget.used >= 3 && budget.used <= 7, `requêtes consommées : ${budget.used}`)
  assert.ok(budget.max - budget.used >= 12, `marge insuffisante : ${budget.max - budget.used}`)
})

test('la lecture des données tient dans la seconde invocation', async () => {
  // Chaque passe a son propre serveur de test : le numéro d'ordre PRONOTE
  // avance à chaque requête, un serveur réutilisé refuserait la reprise.
  const prepare = async () => {
    const fake = createFakePronote()
    const jar = new CookieJar()
    const connection = await openPronoteSession({
      url: 'https://lycee.index-education.net/pronote/eleve.html',
      jar,
      fetchImpl: fake.fetchImpl,
    })
    return {
      fake,
      jar,
      // Ce que la seconde invocation reçoit : de quoi reprendre la session
      // sans repasser par la page d'entrée ni par MonLycée.
      state: JSON.parse(JSON.stringify(dumpPronoteConnection(connection))),
    }
  }

  const read = async (server, wrap) => {
    const jar = new CookieJar()
    for (const [key, cookie] of server.jar.cookies) jar.cookies.set(key, cookie)
    const budget = { used: 0, max: 19 }
    const restored = restorePronoteConnection(server.state, {
      jar,
      fetchImpl: wrap(server.fake.fetchImpl),
      budget,
    })
    const school = await readSchoolData(restored)
    assert.equal(school.source, 'pronote')
    return budget
  }

  const quiet = await read(await prepare(), (fetchImpl) => fetchImpl)
  // Les données de l'élève coûtent nettement moins que la limite : c'est cette
  // marge qui absorbe un réessai réseau au lieu de renvoyer une erreur d'étape.
  assert.ok(quiet.used >= 4 && quiet.used <= 13, `requêtes consommées : ${quiet.used}`)
  assert.ok(quiet.max - quiet.used >= 6, `marge insuffisante : ${quiet.max - quiet.used}`)

  // Une coupure passagère sur la première requête laisse encore de la place.
  let failures = 0
  const retried = await read(
    await prepare(),
    (fetchImpl) => async (url, init) => {
      if (failures === 0) {
        failures += 1
        const error = new TypeError('fetch failed')
        error.cause = { code: 'ECONNRESET', message: 'connection reset by peer' }
        throw error
      }
      return fetchImpl(url, init)
    },
  )
  assert.ok(
    retried.used >= 4 && retried.used <= 15,
    `requêtes consommées après réessai : ${retried.used}`,
  )
  assert.ok(
    retried.max - retried.used >= 4,
    `marge insuffisante après réessai : ${retried.max - retried.used}`,
  )
})

/* ------------------------------------------------------------------ */
/* Double combiné : portail MonLycée puis serveur PRONOTE de test      */
/* ------------------------------------------------------------------ */

const MONLYCEE_START =
  'https://psn.monlycee.net/oauth2/start?rd=https%3A%2F%2Fpsn.monlycee.net%2F'
const MONLYCEE_AUTH =
  'https://auth.monlycee.net/realms/TWIDF/protocol/openid-connect/auth?client_id=psn-web-een'
const MONLYCEE_ACTION =
  'https://auth.monlycee.net/realms/TWIDF/login-actions/authenticate?session_code=abc&amp;execution=def'

function combinedResponse(
  status,
  { location = '', cookies = [], body = '', type = 'text/html' } = {},
) {
  const headers = new Headers({ 'Content-Type': type })
  if (location) headers.set('Location', location)
  for (const cookie of cookies) headers.append('Set-Cookie', cookie)
  return new Response(body, { status, headers })
}

/**
 * Un seul `fetchImpl` sert les deux hôtes, avec un seul compteur de requêtes :
 * c'est ce qui permet de mesurer la première invocation d'un bout à l'autre,
 * du début MonLycée jusqu'à la session PRONOTE ouverte.
 */
function createCombinedPortal() {
  const pronote = createFakePronote()
  let requests = 0

  const monlycee = (target) => {
    if (target.startsWith(MONLYCEE_START)) {
      return combinedResponse(302, {
        location: MONLYCEE_AUTH,
        cookies: ['_oauth2_proxy_csrf=csrf-1; Path=/; Domain=monlycee.net; Secure; HttpOnly'],
      })
    }
    if (target.startsWith(MONLYCEE_AUTH)) {
      return combinedResponse(200, {
        body: `<!doctype html><html><body>
          <form id="kc-form-login" action="${MONLYCEE_ACTION}" method="post">
            <input name="username" />
            <input name="password" type="password" />
            <input type="hidden" name="login" value="Se connecter" />
          </form>
        </body></html>`,
        cookies: ['AUTH_SESSION_ID=session-1; Path=/realms/TWIDF/; Secure; HttpOnly'],
      })
    }
    if (target.startsWith('https://auth.monlycee.net/realms/TWIDF/login-actions/authenticate')) {
      return combinedResponse(302, {
        location: 'https://psn.monlycee.net/oauth2/callback?code=code-1&state=state-1',
        cookies: ['KEYCLOAK_IDENTITY=keycloak-1; Path=/realms/TWIDF/; Secure; HttpOnly'],
      })
    }
    if (target.startsWith('https://psn.monlycee.net/oauth2/callback')) {
      return combinedResponse(302, {
        location: 'https://psn.monlycee.net/',
        cookies: [
          '_oauth2_proxy_csrf=csrf-1; Path=/; Domain=monlycee.net; Secure; HttpOnly',
          '_oauth2_proxy=portal-session; Path=/; Domain=monlycee.net; Secure; HttpOnly',
        ],
      })
    }
    if (target === 'https://psn.monlycee.net/') {
      return combinedResponse(200, { body: '<html><body>MonLycée</body></html>' })
    }
    if (target === 'https://psn.monlycee.net/oauth2/userinfo') {
      return combinedResponse(200, {
        type: 'application/json',
        body: JSON.stringify({
          preferredUsername: 'camille.durand',
          given_name: 'Camille',
          family_name: 'Durand',
          className: 'Terminale 4',
          establishment: 'Lycée Victor Hugo',
        }),
      })
    }
    throw new Error(`Requête MonLycée inattendue : ${target}`)
  }

  const fetchImpl = async (url, init = {}) => {
    requests += 1
    const target = String(url)
    return /(^|\.)monlycee\.net/.test(new URL(target).hostname)
      ? monlycee(target)
      : pronote.fetchImpl(url, init)
  }

  return { fetchImpl, count: () => requests }
}

test('la première invocation tient en un seul passage de bout en bout', async () => {
  const portal = createCombinedPortal()
  const result = await loginToMonlycee('camille.durand', 'secret', {
    fetchImpl: portal.fetchImpl,
    startUrl: MONLYCEE_START,
    pronoteUrl: 'https://lycee.index-education.net/pronote/eleve.html',
    stopBeforeData: true,
  })

  // Le passage est complet : identité MonLycée lue, session PRONOTE ouverte.
  assert.equal(result.student.firstName, 'Camille')
  assert.ok(result.connection, 'la session PRONOTE doit être ouverte')
  assert.equal(result.schoolError, null)

  // Un seul compteur, du début MonLycée jusqu'à la session ouverte, au lieu
  // de deux mesures additionnées : la limite de l'invocation est de 19 et le
  // reste est la marge qui absorbe les réessais réseau.
  const used = portal.count()
  assert.ok(used >= 8 && used <= 15, `requêtes consommées : ${used}`)
  assert.ok(19 - used >= 4, `marge insuffisante : ${19 - used}`)
})
