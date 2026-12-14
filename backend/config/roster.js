'use strict';

const DOCTOR_DB = {
  'General Physician': [
    { name:'Dr. Anil Kumar',   av:'AK', rating:'4.8', fee:'₹500',  exp:'12 yrs', slots:{ morning:['9:00 AM','9:30 AM','10:00 AM','10:30 AM'], evening:['5:00 PM','5:30 PM'] } },
    { name:'Dr. Priya Sharma', av:'PS', rating:'4.6', fee:'₹450',  exp:'8 yrs',  slots:{ morning:['8:30 AM','9:00 AM','11:00 AM'],           evening:['4:30 PM','5:00 PM'] } },
    { name:'Dr. Rajan Das',    av:'RD', rating:'4.7', fee:'₹500',  exp:'15 yrs', slots:{ morning:['10:30 AM','11:00 AM','11:30 AM'],         evening:['6:00 PM','6:30 PM'] } },
  ],
  'ENT Specialist': [
    { name:'Dr. Sunita Rao',     av:'SR', rating:'4.9', fee:'₹700', exp:'18 yrs', slots:{ morning:['9:00 AM','9:30 AM','10:00 AM'],           evening:['4:00 PM','4:30 PM'] } },
    { name:'Dr. Vikram Joshi',   av:'VJ', rating:'4.5', fee:'₹650', exp:'10 yrs', slots:{ morning:['10:00 AM','10:30 AM','11:00 AM'],         evening:['5:00 PM','5:30 PM'] } },
    { name:'Dr. Nandini Pillai', av:'NP', rating:'4.7', fee:'₹700', exp:'14 yrs', slots:{ morning:['8:00 AM','8:30 AM','9:00 AM'],            evening:['3:30 PM','4:00 PM'] } },
  ],
  'Dermatologist': [
    { name:'Dr. Meera Iyer',      av:'MI', rating:'4.8', fee:'₹800', exp:'11 yrs', slots:{ morning:['11:00 AM','11:30 AM','12:00 PM'],        evening:['3:00 PM','3:30 PM'] } },
    { name:'Dr. Sanjay Kapoor',   av:'SK', rating:'4.6', fee:'₹750', exp:'9 yrs',  slots:{ morning:['9:30 AM','10:00 AM'],                    evening:['5:30 PM','6:00 PM'] } },
    { name:'Dr. Lakshmi Suresh',  av:'LS', rating:'4.7', fee:'₹800', exp:'13 yrs', slots:{ morning:['10:00 AM','10:30 AM','11:00 AM'],        evening:['4:00 PM','4:30 PM'] } },
  ],
  'Orthopaedic': [
    { name:'Dr. Rajiv Menon',    av:'RM', rating:'4.9', fee:'₹900',  exp:'20 yrs', slots:{ morning:['9:00 AM','9:30 AM'],                    evening:['2:00 PM','2:30 PM','3:00 PM'] } },
    { name:'Dr. Amit Bose',      av:'AB', rating:'4.6', fee:'₹850',  exp:'12 yrs', slots:{ morning:['10:00 AM','10:30 AM','11:00 AM'],       evening:['4:00 PM','4:30 PM'] } },
    { name:'Dr. Kavya Rao',      av:'KR', rating:'4.7', fee:'₹900',  exp:'16 yrs', slots:{ morning:['8:30 AM','9:00 AM','9:30 AM'],          evening:['5:00 PM','5:30 PM'] } },
    { name:'Dr. Sunil Mathur',   av:'SM', rating:'4.5', fee:'₹850',  exp:'10 yrs', slots:{ morning:['11:00 AM','11:30 AM'],                  evening:['3:30 PM','4:00 PM'] } },
  ],
  'Gynaecologist': [
    { name:'Dr. Priya Nair',    av:'PN', rating:'4.9', fee:'₹900', exp:'14 yrs', slots:{ morning:['10:00 AM','10:30 AM','11:00 AM'],       evening:['4:00 PM','4:30 PM'] } },
    { name:'Dr. Rekha Sharma',  av:'RS', rating:'4.7', fee:'₹850', exp:'12 yrs', slots:{ morning:['9:00 AM','9:30 AM'],                   evening:['5:00 PM','5:30 PM'] } },
    { name:'Dr. Anjali Verma',  av:'AV', rating:'4.6', fee:'₹900', exp:'10 yrs', slots:{ morning:['11:00 AM','11:30 AM'],                 evening:['3:00 PM','3:30 PM'] } },
  ],
  'Cardiologist': [
    { name:'Dr. Suresh Pillai',  av:'SP', rating:'4.9', fee:'₹1200', exp:'22 yrs', slots:{ morning:['9:00 AM','9:30 AM','10:00 AM'],      evening:['5:00 PM','5:30 PM'] } },
    { name:'Dr. Naresh Gupta',   av:'NG', rating:'4.7', fee:'₹1100', exp:'18 yrs', slots:{ morning:['10:00 AM','10:30 AM'],              evening:['4:30 PM','5:00 PM'] } },
    { name:'Dr. Vidya Krishnan', av:'VK', rating:'4.8', fee:'₹1200', exp:'15 yrs', slots:{ morning:['11:00 AM','11:30 AM'],              evening:['3:30 PM','4:00 PM'] } },
  ],
};

function slotTimeToMinutesForServer(timeText) {
  const match = String(timeText || '').trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (!match) return null;
  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2] || '0', 10);
  const meridiem = match[3].toUpperCase();
  if (meridiem === 'AM') {
    if (hours === 12) hours = 0;
  } else if (hours !== 12) {
    hours += 12;
  }
  return hours * 60 + minutes;
}

function buildTodayAvailabilityContext(hour, minute) {
  const nowMinutes = hour * 60 + minute;
  const lines = [];
  Object.entries(DOCTOR_DB).forEach(([specialty, doctors]) => {
    doctors.forEach(doc => {
      const allSlots = [...(doc.slots?.morning || []), ...(doc.slots?.evening || [])];
      const remaining = allSlots.filter(t => {
        const mins = slotTimeToMinutesForServer(t);
        return mins !== null && mins > nowMinutes;
      });
      lines.push(`${doc.name} (${specialty}): ${remaining.length ? remaining.join(', ') : 'NO REMAINING SLOTS TODAY'}`);
    });
  });
  return '\n\nTODAY SLOT AVAILABILITY AFTER CURRENT LOCAL TIME (source of truth for same-day scheduling):\n' + lines.join('\n') + '\nIf the selected doctor line says NO REMAINING SLOTS TODAY, tell the patient: "Sorry, today\'s slots are over. Would you prefer a future date instead?" in the patient\'s current language, and do not list old slots.';
}

module.exports = { DOCTOR_DB, buildTodayAvailabilityContext };
