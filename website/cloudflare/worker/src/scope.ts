/**
 * Scope guard — fast deterministic filter for clearly off-topic ("bullshit")
 * questions (recipes, weather, jokes, news, small talk…). Polytech AI answers
 * ONLY studying / university-life questions (see system prompt section 3).
 *
 * Logic: crisis signals ALWAYS pass (safety first, the model handles them);
 * messages with university/study keywords pass (the model + prompt rule decide);
 * messages matching obvious off-topic patterns with NO uni keywords get a
 * polite canned decline without spending an LLM call. Ambiguous messages pass
 * to the model, whose system prompt enforces the scope rule.
 */

// Signs of crisis / danger — always routed to the model (system prompt §5.3).
const CRISIS_RE =
  /суїцид|самопошкодж|самоушкодж|вбити себе|хочу померти|покінчити з собою|звести рахунки|насильств|згвалтув|б'ють|знущають|переслідують|сталкінг|домагання|bully|harass|kill myself|suicide|self[- ]?harm|want to die|rape|abuse/i;

// University / study domain keywords (UA + EN). If any hit → in scope.
const UNI_KEYWORDS = [
  // Ukrainian
  'універ', 'универ', 'політехн', 'политехн', 'політех', 'политех', 'лпну', 'нулп', 'студент', 'навчання', 'навчатися', 'вивчати', 'дисциплін', 'предмет', 'лекці', 'лекц', 'семінар', 'лабораторн', 'практика', 'стажуван', 'іспит', 'екзамен', 'залік', 'сесія', 'модульн', 'контрольн', 'курсова', 'диплом', 'реферат', 'викладач', 'препод', 'доцент', 'професор', 'декан', 'ректор', 'кафедр', 'аудитор', 'розклад', 'пара', 'вікно', 'хвіст', 'шпаргалк', 'конспект', 'стипенді', 'гуртожит', 'гуртак', 'общаг', 'кампус', 'бібліотек', 'еразмус', 'мобільн', 'відрахув', 'академвідпуст', 'канікул', 'вступ', 'абітур', 'бюджет', 'контракт', 'заліков', 'деканат', 'самоврядуван', 'олімпіад', 'гурток', 'їдальн', 'внс', 'moodle', 'ects', 'student.lpnu', 'vns.lpnu', 'підготув', 'підготовка', 'як вчити', 'вивчити', 'повтор', 'гризти науку', 'гризу', 'нащо звернути увагу', 'другий курс', 'перший курс', 'третій курс', 'четвертий курс',
  // English
  'student', 'university', 'univers', 'college', 'campus', 'dorm', 'hostel', 'scholarship', 'tuition', 'semester', 'exam', 'midterm', 'quiz', 'lecture', 'professor', 'teacher', 'dean', 'rector', 'department', 'faculty', 'class', 'course', 'homework', 'assignment', 'essay', 'thesis', 'transcript', 'gpa', 'credits', 'syllabus', 'timetable', 'schedule', 'deadline', 'enroll', 'retake', 'academic', 'study', 'studying', 'major', 'degree', 'bachelor', 'master', 'internship', 'research', 'library', 'moodle', 'lpnu', 'nulp', 'polytechnic', 'elective',
];

// Obvious off-topic patterns (UA + EN). Only used when NO uni keyword matched.
const OFFTOPIC_RE =
  /смачн\w*|що краще|що смачніше|огірок\w*|помідор\w*|овоч\w*|фрукт\w*|ягод\w*|сир\b|хліб\b|м'ясо|варити|зварити|зварю|смажити|пожарити|запікати|тушкувати|страва|страви|їжа|їсти|поїсти|(?<!під)готувати|(?<!під)готує|(?<!під)приготув|рецепт|інгредієнт|продукти|піца|суп|салат|випічк|торт|каша|гречка|борщ|котлета|сніданок|обід|вечеря|перекус|cook|recipe|bake|ingredient|food|meal|dish|breakfast|lunch|dinner|snack|погода|weather|forecast|гороскоп|horoscope|zodiac|анекдот|жарт|прикол|мем|joke|meme|фільм|кіно|серіал|трейлер|movie|film|series|trailer|новини|news|музик|пісн|пісня|трек|song|lyrics|spotify|казино|casino|ставк|bet|крипто|bitcoin|ціна долара|курс валют|exchange rate|знайомства|dating|спорт|футбол|матч|score/i;

const DECLINE_UK =
  'Це поза моєю сферою: я Polytech AI — асистент студентів НУЛП і відповідаю лише на запитання про навчання та університетське життя (розклад, іспити й сесія, стипендії, гуртожитки, Erasmus+, правила НУЛП). Сформулюй, будь ласка, запитання в цій сфері — і я допоможу.';

const DECLINE_EN =
  "That's outside my scope: I'm Polytech AI, an assistant for NULP (Lviv Polytechnic) students, and I only answer questions about studying and university life — schedule, exams, scholarships, dorms, Erasmus+, university rules. Please rephrase your question within that scope and I'll gladly help.";


// Complaints / meta-questions about the assistant's own scope or behavior —
// answer with a canned apology, never send them to the LLM (they often contain
// study keywords like "навчання" and would otherwise pull irrelevant RAG hits).
const META_COMPLAINT_RE =
  /чому ти (відповів|відповіла|говориш|написав|сказав)|ти ж (маєш|повинен|повинна|мав)|а це (тут )?до чого|чому (ти|ви) мені (це|таке|таку)|не треба було|не треба (було )?відповідати|не пиши мені|не відповідай на (таке|такі)|чому не відповідаєш|чому мовчиш|ти що з'їхав|бот (uyen|тупий)|чому таку (фігню| єрунду)/i;

const META_UK =
  'Вибач за плутанину — я відповідаю лише на запитання про навчання та університетське життя НУЛП (розклад, сесія, іспити, стипендії, гуртожиток, Erasmus+, правила). Якщо твоє запитання саме про це — постав його, і я допоможу. Про себе можу додати: я офіційний AI-асистент НУ «Львівська політехніка», не маю доступу до твоїх даних і не зберігаю історію переписки.';

const META_EN =
  "Sorry for the confusion — I only answer questions about studying and university life at NULP (schedule, exam session, scholarships, dorms, Erasmus+, rules). If your question is about that, just ask and I'll help.";

/** Scope is enforced by the system prompt (§3) only — the deterministic off-topic
 *  decline was removed (it false-positived on legit study questions, e.g.
 *  "підготуватись" contains "готувати"). Kept as always-null for compatibility. */
export function offTopicReply(_message: string, _lang: string): string | null {
  return null;
}
