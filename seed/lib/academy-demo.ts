import { PrismaClient } from '@prisma/client';
import { uuidV5 } from '../../src/common/ids';
import { addDays, istDateOf, isoWeekday, istToUtc } from '../../src/domain/time';
import { cityId } from './ref';

const NS = '3d8f2b7a-1c64-4e0a-9d2e-5a7b6c8d9e01';
const id = (k: string) => uuidV5(`demo:acad:${k}`, NS);
const D = (date: string) => new Date(`${date}T00:00:00Z`);

/**
 * Idempotent extra (runs on existing DBs too): "Kochi Smash Academy" owned by the academy-owner login, with 3 verified
 * member coaches, 2 shared centres, 3 active batches, 6 paying students, sessions, payments (this and last month),
 * a paid payout for last month and one pending coach invite. Runs once: the academy id marks it as present.
 */
export async function seedAcademyOwner(prisma: PrismaClient, ownerPhone: string, log: (m: string) => void = () => undefined) {
  const academyId = id('academy');
  if (await prisma.academies.findUnique({ where: { id: academyId } })) return { skipped: true };
  const now = new Date();
  const today = istDateOf(now);
  const city = cityId('Kochi');
  const monthStart = `${today.slice(0, 7)}-01`;
  const lastMonthStart = istDateOf(new Date(istToUtc(monthStart, '00:00').getTime() - 86_400_000)).slice(0, 7) + '-01';
  const monthEnd = istDateOf(new Date(istToUtc(`${addDays(monthStart, 32).slice(0, 7)}-01`, '00:00').getTime() - 86_400_000));
  const mkUser = async (key: string, phone: string, name: string, role: 'ACADEMY_ADMIN' | 'COACH' | 'STUDENT') => {
    const u = await prisma.users.upsert({
      where: { phone_e164: `+91${phone}` }, update: { deleted_at: null, is_suspended: false },
      create: { id: id(`user:${key}`), phone_e164: `+91${phone}`, name, city_id: city, last_active_role: role, kyc_status: role === 'STUDENT' ? 'NOT_STARTED' : 'PASSED', created_at: now, updated_at: now },
    });
    await prisma.user_roles.upsert({ where: { user_id_role: { user_id: u.id, role } }, update: {}, create: { user_id: u.id, role } });
    await prisma.user_sports.upsert({ where: { user_id_sport_code: { user_id: u.id, sport_code: 'BADMINTON' } }, update: {}, create: { user_id: u.id, sport_code: 'BADMINTON' } });
    return u.id;
  };

  const ownerId = await mkUser('owner', ownerPhone, 'Anita Varghese', 'ACADEMY_ADMIN');
  await prisma.academies.create({ data: { id: academyId, name: 'Kochi Smash Academy', admin_user_id: ownerId, city_id: city, payout_to_academy: true, created_at: now } });

  // shared centres
  const venues = [
    { key: 'v1', name: 'Smash Arena Indoor Hall', area: 'Kadavanthra', lat: 9.9667, lng: 76.2999 },
    { key: 'v2', name: 'Smash Arena Court Complex', area: 'Edappally', lat: 10.0261, lng: 76.3084 },
  ];
  for (const v of venues) {
    await prisma.venues.create({ data: { id: id(v.key), academy_id: academyId, owner_coach_id: null, name: v.name, address: `${v.area}, Kochi`, area: v.area, city_id: city, pincode: '682020', lat: v.lat.toFixed(6), lng: v.lng.toFixed(6), facilities: ['Parking', 'Drinking water', 'Changing rooms'], created_at: now } });
    await prisma.venue_sports.create({ data: { venue_id: id(v.key), sport_code: 'BADMINTON', venue_type: 'INDOOR_WOODEN' } });
  }

  // coaches (verified, members)
  const coachDefs = [['c1', '9000000111', 'Rahul Menon', 'v1', 'Tue/Fri'], ['c2', '9000000112', 'Divya Nair', 'v1', 'Mon/Thu'], ['c3', '9000000113', 'Sanjay Pillai', 'v2', 'Wed/Sat']];
  const days = [[2, 5], [1, 4], [3, 6]];
  const firstVerified = new Date(now.getTime() - 100 * 86_400_000);
  const coaches: { cid: string; uid: string; venue: string; weekdays: number[]; title: string; name: string }[] = [];
  for (let i = 0; i < coachDefs.length; i++) {
    const [key, phone, name, venue] = coachDefs[i];
    const uid = await mkUser(key, phone, name, 'COACH');
    const cid = id(`coach:${key}`);
    await prisma.coaches.create({ data: {
      id: cid, user_id: uid, display_name: name, bio: `${name} coaches badminton at Kochi Smash Academy, working with beginners, juniors and club players on footwork, strokes and match play.`.padEnd(120, ' '),
      languages: ['English', 'Malayalam'], police_verified: true, first_verified_at: firstVerified, academy_id: academyId,
      payout_method: 'UPI', payout_masked: `${name[0].toLowerCase()}•••@okhdfc`, payout_ref: `fa_demo_acad_${i}`, payout_verified: true, created_at: firstVerified, updated_at: now,
    } });
    await prisma.coach_sports.create({ data: { coach_id: cid, sport_code: 'BADMINTON', years_coaching: 8 + i, playing_level: 'STATE', specialisations: ['Footwork'], status: 'VERIFIED', verified_at: firstVerified, created_at: firstVerified } });
    await prisma.credentials.create({ data: { id: id(`cred:${key}`), coach_id: cid, sport_code: 'BADMINTON', type: 'NIS', issuer: 'NIS Patiala', year: 2016, file_key: `demo/credentials/acad-${i}.pdf`, verified: true } });
    coaches.push({ cid, uid, venue, weekdays: days[i], title: ['Junior Smash', 'Evening Advanced', 'Weekend Club'][i], name });
  }

  // students (one adult player each)
  const first = ['Aarav', 'Meera', 'Kiran', 'Nandini', 'Rohan', 'Isha'];
  const students: { uid: string; pid: string; name: string }[] = [];
  for (let i = 0; i < 6; i++) {
    const uid = await mkUser(`s${i}`, `9000000${121 + i}`, `${first[i]} Kurian`, 'STUDENT');
    const pid = id(`player:s${i}`);
    const dob = new Date(now); dob.setUTCFullYear(dob.getUTCFullYear() - (20 + i));
    await prisma.players.create({ data: { id: pid, owner_user_id: uid, is_self: true, first_name: first[i], last_name: 'Kurian', dob, gender: i % 2 ? 'FEMALE' : 'MALE', city_id: city, created_at: now, updated_at: now } });
    await prisma.player_sports.create({ data: { player_id: pid, sport_code: 'BADMINTON', level: 'INTERMEDIATE', attributes: {} } });
    students.push({ uid, pid, name: first[i] });
  }

  // batches, sessions (3 weeks back, 2 weeks ahead), enrolments, attendance, payments
  const start = addDays(today, -60);
  let payN = 0;
  const payments: any[] = [];
  const capturedThis = new Date(Math.min(now.getTime() - 3_600_000, istToUtc(addDays(monthStart, 2), '10:00').getTime()));
  const capturedLast = istToUtc(addDays(lastMonthStart, 3), '10:00');
  for (let b = 0; b < coaches.length; b++) {
    const c = coaches[b];
    const bid = id(`batch:${b}`);
    await prisma.batches.create({ data: { id: bid, coach_id: c.cid, sport_code: 'BADMINTON', venue_id: id(c.venue), title: c.title, level: 'INTERMEDIATE', min_age: 14, max_age: 45, gender: 'OPEN', capacity: 12, fee_type: 'MONTHLY', fee_paise: 200000, trial_allowed: true, trial_fee_paise: 0, start_date: D(start), status: 'ACTIVE', created_at: D(start), updated_at: now } });
    for (const [i, w] of c.weekdays.entries()) await prisma.batch_schedule.create({ data: { id: id(`sched:${b}:${i}`), batch_id: bid, weekday: w, start_time: new Date('1970-01-01T17:00:00Z'), duration_min: 90 } });
    const mine = [students[b * 2], students[b * 2 + 1]];
    const enrol: Record<string, string> = {};
    for (const s of mine) {
      const eid = id(`enrol:${b}:${s.pid}`); enrol[s.pid] = eid;
      await prisma.enrolments.create({ data: { id: eid, batch_id: bid, player_id: s.pid, enrolled_by_user_id: s.uid, status: 'ACTIVE', plan: 'MONTHLY', cycle_start: D(monthStart), cycle_end: D(monthEnd), created_at: D(start), updated_at: now } });
    }
    for (let d = -21; d <= 14; d++) {
      const date = addDays(today, d);
      if (!c.weekdays.includes(isoWeekday(date))) continue;
      const sid = id(`session:${b}:${date}`);
      const startsAt = istToUtc(date, '17:00'); const endsAt = new Date(startsAt.getTime() + 90 * 60_000);
      await prisma.sessions.create({ data: { id: sid, kind: 'BATCH', batch_id: bid, coach_id: c.cid, sport_code: 'BADMINTON', venue_id: id(c.venue), starts_at: startsAt, ends_at: endsAt, status: endsAt < now ? 'COMPLETED' : 'SCHEDULED', created_at: D(start) } });
      for (const s of mine) {
        await prisma.session_participants.create({ data: { session_id: sid, player_id: s.pid, enrolment_id: enrol[s.pid], is_trial: false } });
        if (endsAt < now) await prisma.attendance.create({ data: { session_id: sid, player_id: s.pid, status: (d + b + mine.indexOf(s)) % 5 === 0 ? 'ABSENT' : 'PRESENT', source: 'COACH', marked_by_user_id: c.uid, marked_at: endsAt } });
      }
    }
    for (const s of mine) {
      for (const [when, label] of [[capturedLast, 'last'], [capturedThis, 'this']] as const) {
        payN++;
        payments.push({ id: id(`pay:${label}:${b}:${s.pid}`), payer_user_id: s.uid, purpose: label === 'last' ? 'RENEWAL' : 'ENROLMENT', enrolment_id: enrol[s.pid], coach_id: c.cid, amount_paise: 200000, commission_paise: 20000, status: 'CAPTURED', gateway: 'razorpay', gateway_order_id: `order_demo_acad_${payN}`, gateway_payment_id: `pay_demo_acad_${payN}`, method: 'upi', idempotency_key: `demo-acad-${payN}`, captured_at: when, created_at: when, updated_at: when });
      }
    }
  }
  await prisma.payments.createMany({ data: payments, skipDuplicates: true });

  // last month's payout to the academy (marked paid), items linked via raw SQL (payout_items is @ignore)
  const lastPays = payments.filter((p) => p.captured_at === capturedLast);
  const gross = lastPays.reduce((s, p) => s + p.amount_paise, 0); const comm = lastPays.reduce((s, p) => s + p.commission_paise, 0);
  const gst = Math.round(comm * 0.18);
  const payoutId = id('payout:last');
  await prisma.payouts.create({ data: { id: payoutId, academy_id: academyId, period_start: D(lastMonthStart), period_end: D(addDays(monthStart, -1)), gross_paise: gross, commission_paise: comm, gst_on_commission_paise: gst, refunds_paise: 0, net_paise: gross - comm - gst, status: 'PAID', gateway_payout_id: 'pout_demo_acad_1', scheduled_for: D(addDays(monthStart, 4)), paid_at: new Date(Math.min(now.getTime(), istToUtc(addDays(monthStart, 4), '11:00').getTime())), created_at: now } });
  for (const p of lastPays) await prisma.$executeRaw`INSERT INTO payout_items (payout_id, payment_id, amount_paise) VALUES (${payoutId}::uuid, ${p.id}::uuid, ${p.amount_paise})`;

  await prisma.academy_invites.create({ data: { id: id('invite:1'), academy_id: academyId, phone_e164: '+919100000999', status: 'PENDING', invited_by_user_id: ownerId, created_at: now } });
  log(`academy demo: Kochi Smash Academy (owner ${ownerPhone}), ${coaches.length} coaches, ${students.length} students`);
  return { skipped: false };
}
