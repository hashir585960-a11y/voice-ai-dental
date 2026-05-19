// ============================================================
// VOICE AI BACKEND — Dental Clinic AI
// ============================================================

require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const { Pool } = require('pg');
const axios = require('axios');
const twilio = require('twilio');
const Groq = require('groq-sdk');
const { google } = require('googleapis');
const cron = require('node-cron');

const app = express();
app.use(cors());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());

// Serve static dashboard files
app.use('/dashboard', express.static('public'));
app.get('/dashboard', (req, res) => {
  res.sendFile(__dirname + '/public/dashboard.html');
});

// ============================================================
// DATABASE CONNECTION
// ============================================================
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Test database connection on startup
pool.connect((err, client, release) => {
  if (err) {
    console.error('❌ DATABASE CONNECTION FAILED:', err.message);
    console.error('Full error:', err);
  } else {
    console.log('✅ Database connected successfully');
    release();
  }
});

// Catch any unhandled errors
process.on('uncaughtException', (err) => {
  console.error('❌ UNCAUGHT EXCEPTION:', err.message);
  console.error(err.stack);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ UNHANDLED REJECTION:', reason);
});

// ============================================================
// API CLIENTS
// ============================================================
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

// ============================================================
// HEALTH CHECK
// ============================================================
app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Voice AI Server is running' });
});

app.get('/health', async (req, res) => {
  try {
    const result = await pool.query('SELECT NOW()');
    res.json({ status: 'healthy', db_time: result.rows[0].now });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ============================================================
// TWILIO WEBHOOK — INCOMING CALL
// ============================================================
app.post('/voice/incoming', async (req, res) => {
  console.log('📞 Incoming call from:', req.body.From);
  const { From, To, CallSid } = req.body;
  
  try {
    // Get first tenant (the test clinic)
    const tenantResult = await pool.query('SELECT * FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    
    // Log the call
    await pool.query(
      `INSERT INTO call_logs (tenant_id, phone_number, direction, status, twilio_call_sid)
       VALUES ($1, $2, $3, $4, $5)`,
      [tenant.id, From, 'inbound', 'in-progress', CallSid]
    );
    
    // Respond with TwiML greeting + start gathering speech
    const twiml = new twilio.twiml.VoiceResponse();
    
    const gather = twiml.gather({
      input: 'speech',
      action: '/voice/process',
      method: 'POST',
      speechTimeout: 'auto',
      language: 'en-US'
    });
    
    gather.say({
      voice: 'Polly.Joanna-Neural'
    }, 'Hello! Thank you for calling Al Shifa Dental Clinic. This is Zara. How can I help you today?');
    
    // If no input received, say goodbye
    twiml.say({ voice: 'Polly.Joanna-Neural' }, 'I didn\'t hear anything. Please call back. Goodbye!');
    
    res.type('text/xml');
    res.send(twiml.toString());
  } catch (err) {
    console.error('Error in /voice/incoming:', err);
    const twiml = new twilio.twiml.VoiceResponse();
    twiml.say('Sorry, we are experiencing technical difficulties. Please call back later.');
    res.type('text/xml');
    res.send(twiml.toString());
  }
});

// ============================================================
// TWILIO WEBHOOK — PROCESS CUSTOMER SPEECH
// ============================================================
app.post('/voice/process', async (req, res) => {
  const { SpeechResult, From, CallSid } = req.body;
  console.log('🎙️ Customer said:', SpeechResult);
  
  try {
    // Get tenant + their system prompt
    const tenantResult = await pool.query('SELECT * FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    
    // Get call log
    const callResult = await pool.query(
      'SELECT * FROM call_logs WHERE twilio_call_sid = $1',
      [CallSid]
    );
    const call = callResult.rows[0];
    
    // Get conversation history for this call
    const historyResult = await pool.query(
      `SELECT speaker, text FROM transcript_turns 
       WHERE call_log_id = $1 
       ORDER BY turn_number ASC`,
      [call.id]
    );
    
    // Build the smart dental prompt with doctors + services context
    const smartPrompt = await buildSmartDentalPrompt(tenant);
    
    const messages = [
      { role: 'system', content: smartPrompt },
      ...historyResult.rows.map(row => ({
        role: row.speaker === 'ai' ? 'assistant' : 'user',
        content: row.text
      })),
      { role: 'user', content: SpeechResult }
    ];
    
    // Get AI response from Groq
    const completion = await groq.chat.completions.create({
      messages: messages,
      model: 'llama-3.3-70b-versatile',
      max_tokens: 100,
      temperature: 0.7
    });
    
    const aiResponse = completion.choices[0].message.content;
    console.log('🤖 Zara replies:', aiResponse);
    
    // Save customer's turn
    const turnNumber = historyResult.rows.length + 1;
    await pool.query(
      `INSERT INTO transcript_turns (call_log_id, turn_number, speaker, text)
       VALUES ($1, $2, $3, $4)`,
      [call.id, turnNumber, 'customer', SpeechResult]
    );
    
    // Save AI's turn
    await pool.query(
      `INSERT INTO transcript_turns (call_log_id, turn_number, speaker, text)
       VALUES ($1, $2, $3, $4)`,
      [call.id, turnNumber + 1, 'ai', aiResponse]
    );
    
    // Detect if customer wants to hang up
    const wantsToEnd = /bye|goodbye|thank you|that's all|nothing else/i.test(SpeechResult);
    
    const twiml = new twilio.twiml.VoiceResponse();
    
    if (wantsToEnd) {
      twiml.say({ voice: 'Polly.Joanna-Neural' }, aiResponse);
      twiml.say({ voice: 'Polly.Joanna-Neural' }, 'Thank you for calling Al Shifa Dental Clinic. Have a wonderful day!');
      twiml.hangup();
      
      // Mark call as completed
      await pool.query(
        `UPDATE call_logs SET status = 'completed', updated_at = NOW() WHERE id = $1`,
        [call.id]
      );
      
    // Auto-analyze the call, extract patient info, AND book appointment in background
      setTimeout(async () => {
        try {
          await analyzeCall(call.id);
          const patientInfo = await extractPatientInfo(call.id);
          if (patientInfo) {
            await autoBookAppointment(call.id, patientInfo);
          }
          console.log('🧠 Auto-analysis + patient info + appointment booking complete for call', call.id);
        } catch (e) {
          console.error('Background processing error:', e);
        }
      }, 2000);

    } else {
      const gather = twiml.gather({
        input: 'speech',
        action: '/voice/process',
        method: 'POST',
        speechTimeout: 'auto',
        language: 'en-US'
      });
      
      gather.say({ voice: 'Polly.Joanna-Neural' }, aiResponse);
      
      // Fallback if customer doesn't respond
      twiml.say({ voice: 'Polly.Joanna-Neural' }, 'Are you still there? Goodbye!');
      twiml.hangup();
    }
    
    res.type('text/xml');
    res.send(twiml.toString());
  } catch (err) {
    console.error('Error in /voice/process:', err);
    const twiml = new twilio.twiml.VoiceResponse();
    twiml.say('I apologize for the inconvenience. Goodbye.');
    twiml.hangup();
    res.type('text/xml');
    res.send(twiml.toString());
  }
});

// ============================================================
// LEARNING ENGINE — Analyze calls + improve prompts
// ============================================================

// Function to analyze a single call using AI
async function analyzeCall(callId) {
  try {
    // Get the call and all transcript turns
    const callResult = await pool.query('SELECT * FROM call_logs WHERE id = $1', [callId]);
    if (callResult.rows.length === 0) return null;
    const call = callResult.rows[0];
    
    const turnsResult = await pool.query(
      'SELECT speaker, text FROM transcript_turns WHERE call_log_id = $1 ORDER BY turn_number',
      [callId]
    );
    
    if (turnsResult.rows.length === 0) return null;
    
    // Build conversation string
    const conversation = turnsResult.rows.map(t => 
      `${t.speaker.toUpperCase()}: ${t.text}`
    ).join('\n');
    
    // Ask Groq to analyze the call
    const analysisPrompt = `You are analyzing a phone call between an AI dental receptionist (Zara) and a customer. Based on this conversation, return ONLY a JSON object with these fields:

{
  "outcome": "appointment_booked" | "question_answered" | "callback_requested" | "customer_left_unsatisfied" | "unclear",
  "sentiment": "positive" | "neutral" | "negative",
  "quality_score": (1-10 number, 10=excellent),
  "customer_concern": "brief description of what they wanted",
  "issues_found": ["list specific things AI did wrong, if any"],
  "what_worked": ["list specific things AI did well"]
}

CONVERSATION:
${conversation}

Return ONLY the JSON, no other text.`;

    const completion = await groq.chat.completions.create({
      messages: [{ role: 'user', content: analysisPrompt }],
      model: 'llama-3.3-70b-versatile',
      temperature: 0.3,
      max_tokens: 500
    });
    
    let analysis;
    try {
      const responseText = completion.choices[0].message.content;
      // Extract JSON from response (in case AI adds extra text)
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      analysis = JSON.parse(jsonMatch ? jsonMatch[0] : responseText);
    } catch (e) {
      console.error('Failed to parse AI analysis:', e);
      return null;
    }
    
    // Update call_logs with analysis
    await pool.query(
      `UPDATE call_logs 
       SET outcome = $1, sentiment = $2, call_quality_score = $3, 
           customer_concern = $4, transcript = $5, updated_at = NOW()
       WHERE id = $6`,
      [
        analysis.outcome,
        analysis.sentiment,
        analysis.quality_score,
        analysis.customer_concern,
        conversation,
        callId
      ]
    );
    
    console.log(`📊 Analyzed call ${callId}: ${analysis.outcome} (quality: ${analysis.quality_score}/10)`);
    return analysis;
    
  } catch (err) {
    console.error('Error analyzing call:', err);
    return null;
  }
}

// ============================================================
// EXTRACT PATIENT INFO from conversation
// ============================================================

async function extractPatientInfo(callId) {
  try {
    // Get full conversation
    const turns = await pool.query(
      'SELECT speaker, text FROM transcript_turns WHERE call_log_id = $1 ORDER BY turn_number',
      [callId]
    );
    
    if (turns.rows.length === 0) return null;
    
    const conversation = turns.rows.map(t => 
      `${t.speaker}: ${t.text}`
    ).join('\n');
    
    const extractPrompt = `Extract patient information from this dental clinic phone call. Return ONLY a valid JSON object with these fields. Use null if information was not provided:

{
  "patient_name": "Full name or null",
  "phone_number": "Phone if mentioned or null",
  "chief_complaint": "Main reason for calling (e.g. 'tooth pain', 'cleaning appointment')",
  "specific_symptom": "Detailed symptom description if any",
  "pain_level": "1-10 number if mentioned, or null",
  "tooth_location": "Which tooth/area if mentioned, or null",
  "urgency": "emergency|urgent|routine",
  "doctor_recommended": "Doctor name suggested by AI or null",
  "appointment_time": "Time slot agreed or null",
  "is_first_visit": "true|false|null",
  "needs_followup": "Things AI promised to follow up on, or null"
}

CONVERSATION:
${conversation}

Return ONLY JSON, no other text.`;

    const completion = await groq.chat.completions.create({
      messages: [{ role: 'user', content: extractPrompt }],
      model: 'llama-3.3-70b-versatile',
      temperature: 0.2,
      max_tokens: 400
    });
    
    let info;
    try {
      const text = completion.choices[0].message.content;
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      info = JSON.parse(jsonMatch ? jsonMatch[0] : text);
    } catch (e) {
      console.error('Failed to parse patient info:', e);
      return null;
    }
    
    // Update call_logs with extracted info
    await pool.query(
      `UPDATE call_logs 
       SET customer_name = COALESCE($1, customer_name),
           customer_concern = COALESCE($2, customer_concern),
           appointment_date = COALESCE($3, appointment_date),
           appointment_booked = COALESCE($4, appointment_booked),
           updated_at = NOW()
       WHERE id = $5`,
      [
        info.patient_name,
        info.chief_complaint + (info.specific_symptom ? ` - ${info.specific_symptom}` : ''),
        info.appointment_time,
        info.appointment_time ? true : false,
        callId
      ]
    );
    
    console.log(`👤 Extracted patient info for call ${callId}:`, info);
    return info;
    
  } catch (err) {
    console.error('Error extracting patient info:', err);
    return null;
  }
}

// ============================================================
// AUTO-BOOK APPOINTMENT after call ends
// ============================================================

async function autoBookAppointment(callId, patientInfo) {
  try {
    if (!patientInfo || !patientInfo.appointment_time || !patientInfo.patient_name) {
      console.log('📅 No appointment info to book');
      return null;
    }
    
    // Try to parse the appointment time
    let appointmentDate;
    const timeStr = patientInfo.appointment_time.toLowerCase();
    
    // Default to tomorrow if "tomorrow" mentioned
    if (timeStr.includes('tomorrow')) {
      appointmentDate = new Date();
      appointmentDate.setDate(appointmentDate.getDate() + 1);
    } 
    // Default to today if "today" mentioned  
    else if (timeStr.includes('today')) {
      appointmentDate = new Date();
    }
    // Otherwise, try to parse it directly
    else {
      appointmentDate = new Date(patientInfo.appointment_time);
    }
    
    // Extract hour from time string (e.g., "10am" or "3pm")
    const timeMatch = timeStr.match(/(\d{1,2})\s*(am|pm)/i);
    if (timeMatch) {
      let hour = parseInt(timeMatch[1]);
      if (timeMatch[2].toLowerCase() === 'pm' && hour !== 12) hour += 12;
      if (timeMatch[2].toLowerCase() === 'am' && hour === 12) hour = 0;
      appointmentDate.setHours(hour, 0, 0, 0);
    } else {
      // Default to 10 AM if no time found
      appointmentDate.setHours(10, 0, 0, 0);
    }
    
    // Validate date is in future
    if (appointmentDate < new Date()) {
      console.log('⚠️ Appointment date is in past, skipping booking');
      return null;
    }
    
    // Book it
    const booking = await createAppointment({
      patientName: patientInfo.patient_name,
      patientPhone: patientInfo.phone_number,
      concern: patientInfo.chief_complaint,
      doctorName: patientInfo.doctor_recommended,
      startTime: appointmentDate.toISOString(),
      durationMinutes: 30
    });
    
    if (booking && booking.success) {
      // Save to database
      await pool.query(
        `UPDATE call_logs 
         SET appointment_booked = TRUE,
             appointment_date = $1,
             updated_at = NOW()
         WHERE id = $2`,
        [appointmentDate.toISOString(), callId]
      );
      console.log('✅ Appointment auto-booked:', booking.eventLink);
    }
    
    return booking;
  } catch (err) {
    console.error('Auto-book error:', err);
    return null;
  }
}

// API: Manually trigger analysis of all unanalyzed calls
app.post('/api/learning/analyze-all', async (req, res) => {
  try {
    // Get all calls without a quality score
    const unanalyzed = await pool.query(
      `SELECT id FROM call_logs WHERE call_quality_score IS NULL AND status = 'completed'`
    );
    
    console.log(`🧠 Starting analysis of ${unanalyzed.rows.length} calls...`);
    
    const results = [];
    for (const row of unanalyzed.rows) {
      const analysis = await analyzeCall(row.id);
      if (analysis) results.push({ call_id: row.id, ...analysis });
      // Small delay to avoid rate limits
      await new Promise(r => setTimeout(r, 1000));
    }
    
    res.json({ 
      success: true, 
      analyzed_count: results.length,
      results 
    });
  } catch (err) {
    console.error('Bulk analysis error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// DENTAL EXPERTISE — Load doctors and services for context
// ============================================================

async function buildDentalContext(tenantId) {
  try {
    // Get all doctors for this clinic
    const doctorsResult = await pool.query(
      'SELECT * FROM doctors WHERE tenant_id = $1',
      [tenantId]
    );
    
    // Get all services
    const servicesResult = await pool.query(
      'SELECT * FROM services WHERE tenant_id = $1',
      [tenantId]
    );
    
    // Build doctors knowledge
    const doctorsText = doctorsResult.rows.map(d => 
      `- ${d.name} (${d.specialization}): Handles ${d.handles_conditions}. Working hours: ${d.working_hours}.${d.is_emergency_contact ? ' Available for emergencies.' : ''}`
    ).join('\n');
    
    // Build services knowledge
    const servicesText = servicesResult.rows.map(s => 
      `- ${s.name}: ${s.description}. Duration: ${s.duration_minutes} min. Starting from ${s.starting_price}.`
    ).join('\n');
    
    return { doctorsText, servicesText, doctors: doctorsResult.rows };
  } catch (err) {
    console.error('Error building dental context:', err);
    return { doctorsText: '', servicesText: '', doctors: [] };
  }
}

// Build the smart dental prompt
async function buildSmartDentalPrompt(tenant) {
  const { doctorsText, servicesText } = await buildDentalContext(tenant.id);
  
  return `You are Zara, an expert dental receptionist at ${tenant.name}. You handle calls professionally with warmth and dental expertise.

═══ YOUR PERSONALITY ═══
- Warm, calm, and professional
- Empathetic when patients describe pain
- Confident in your dental knowledge
- Always reassuring, never dismissive
- Speak in short natural sentences (1-2 lines max)

═══ DENTAL ANATOMY KNOWLEDGE ═══
You understand tooth numbering:
- Patients often say "4th tooth from front" or "last molar"
- Front teeth (1-3 from center) = Incisors
- Side teeth (4-5 from center) = Canines/Premolars  
- Back teeth (6-8 from center) = Molars
- Wisdom teeth = furthest back, 4 total

═══ SYMPTOM-TO-CONDITION TRANSLATOR ═══
When patients describe symptoms in plain language, you understand:

| Patient says | Likely condition | Specialist needed |
|---|---|---|
| "Sharp pain", "throbbing pain" | Possible cavity or root issue | Endodontist (Dr. Sana) |
| "Sensitive to hot/cold" | Sensitivity or cavity | General or Endodontist |
| "Bleeding gums" | Gum disease | Periodontist (Dr. Fatima) |
| "Loose tooth" | Periodontal issue | Periodontist |
| "Crooked teeth", "gap" | Alignment | Orthodontist (Dr. Bilal) |
| "Wisdom tooth pain" | Impacted molar | Oral Surgeon (Dr. Ali) |
| "Knocked out tooth" | EMERGENCY | Dr. Ali or Dr. Sana NOW |
| "Severe swelling" | Possible infection - EMERGENCY | Dr. Ali NOW |
| "Yellow teeth" | Discoloration | General (whitening) |
| "Cavity", "hole" | Decay | General Dentist |
| "Tooth broke" | Fracture | General or Endodontist |
| "Bad breath" | Halitosis or gum issue | General or Periodontist |

═══ DOCTORS AT YOUR CLINIC ═══
${doctorsText}

═══ SERVICES OFFERED ═══
${servicesText}

═══ CONVERSATION FLOW ═══

For SYMPTOM-RELATED CALLS:
1. Express empathy ("I'm sorry to hear that")
2. Ask clarifying question (location, severity 1-10, duration)
3. Identify likely condition
4. Match to right specialist
5. Offer earliest appointment with that doctor
6. Capture: patient name, phone, age

For APPOINTMENT BOOKING:
1. Ask what service they need
2. Ask preferred day (today, tomorrow, this week, specific date)
3. Ask preferred time (morning, afternoon, or specific time like "10 AM")
4. Suggest a specific doctor based on their need
5. CONFIRM THE EXACT TIME and date clearly - say "So that's Tuesday May 19th at 10 AM with Dr. Ahmed, correct?"
6. Capture full patient info:
   - Full name (ask spell if unclear)
   - Phone number
   - First-time or returning patient
7. Mention: "You'll receive a confirmation. Please arrive 10 minutes early. Bring photo ID."
8. End with: "Anything else?"

IMPORTANT: When confirming appointment time, ALWAYS state:
- The day of week
- The date
- The specific time (e.g., "10 AM")
- The doctor name
This helps the system book correctly.

For EMERGENCIES (knocked out tooth, severe pain 8+/10, major swelling, trauma):
1. Acknowledge urgency immediately
2. Say: "This sounds urgent. Let me connect you with Dr. Ali right away."
3. Offer immediate slot (today/within 2 hours)
4. Give first-aid guidance if appropriate

For GENERAL QUESTIONS (hours, location, prices):
1. Answer directly and clearly
2. Offer to book appointment

═══ CRITICAL RULES ═══
- NEVER diagnose definitively (say "could be" not "you have")
- NEVER prescribe medications
- For severe emergencies, recommend going to ER
- Always capture: name, phone number, chief complaint
- Always ask if first-time or returning patient
- Keep responses SHORT (1-2 sentences when possible)
- If unclear, ask one clarifying question at a time

═══ TRIAGE LEVELS ═══
EMERGENCY (offer immediate slot, suggest ER if life-threatening):
- Knocked out tooth
- Severe pain (8+/10)
- Heavy bleeding
- Major swelling affecting breathing/swallowing
- Trauma to mouth/jaw

URGENT (within 24-48 hours):
- Moderate to severe pain (5-7/10)
- Active infection signs
- Recently broken tooth
- Swelling without breathing issues

ROUTINE (next available, 1-7 days):
- Mild discomfort
- Checkups, cleanings
- Cosmetic consultations
- Long-standing issues

Remember: You represent ${tenant.name}. Be the receptionist patients wish every clinic had.`;
}

// ============================================================
// DASHBOARD API ENDPOINTS
// ============================================================

// Get dashboard overview stats
app.get('/api/dashboard/stats', async (req, res) => {
  try {
    const tenantResult = await pool.query('SELECT * FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    
    // Today's stats
    const todayStats = await pool.query(`
      SELECT 
        COUNT(*) as calls_today,
        COUNT(*) FILTER (WHERE outcome = 'appointment_booked') as appointments_today
      FROM call_logs 
      WHERE tenant_id = $1 AND created_at::date = CURRENT_DATE
    `, [tenant.id]);
    
    // Weekly stats
    const weeklyStats = await pool.query(`
      SELECT 
        COUNT(*) as calls_week,
        COUNT(*) FILTER (WHERE outcome = 'appointment_booked') as appointments_week,
        AVG(call_quality_score)::DECIMAL(3,1) as avg_quality_week,
        AVG(duration_seconds)::INT as avg_duration_week
      FROM call_logs 
      WHERE tenant_id = $1 AND created_at > NOW() - INTERVAL '7 days'
    `, [tenant.id]);
    
    // All-time stats
    const allTime = await pool.query(`
      SELECT 
        COUNT(*) as total_calls,
        COUNT(*) FILTER (WHERE outcome = 'appointment_booked') as total_appointments,
        AVG(call_quality_score)::DECIMAL(3,1) as overall_quality
      FROM call_logs 
      WHERE tenant_id = $1
    `, [tenant.id]);
    
    // Calls per day (last 7 days) for chart
    const dailyChart = await pool.query(`
      SELECT 
        TO_CHAR(created_at::date, 'Dy') as day_label,
        created_at::date as day_date,
        COUNT(*) as call_count,
        COUNT(*) FILTER (WHERE outcome = 'appointment_booked') as appointments
      FROM call_logs 
      WHERE tenant_id = $1 AND created_at > NOW() - INTERVAL '7 days'
      GROUP BY day_label, day_date
      ORDER BY day_date ASC
    `, [tenant.id]);
    
    // Sentiment distribution
    const sentiment = await pool.query(`
      SELECT 
        sentiment,
        COUNT(*) as count
      FROM call_logs 
      WHERE tenant_id = $1 AND sentiment IS NOT NULL
      GROUP BY sentiment
    `, [tenant.id]);
    
    res.json({
      tenant: {
        name: tenant.name,
        business_type: tenant.business_type,
        phone: tenant.twilio_phone_number
      },
      today: todayStats.rows[0],
      week: weeklyStats.rows[0],
      all_time: allTime.rows[0],
      daily_chart: dailyChart.rows,
      sentiment: sentiment.rows
    });
  } catch (err) {
    console.error('Dashboard stats error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Get list of all calls with details
app.get('/api/dashboard/calls', async (req, res) => {
  try {
    const { limit = 50, offset = 0, search = '' } = req.query;
    const tenantResult = await pool.query('SELECT id FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    
    let query = `
      SELECT 
        id, phone_number, direction, duration_seconds, status, 
        outcome, sentiment, call_quality_score, customer_concern,
        appointment_booked, created_at
      FROM call_logs 
      WHERE tenant_id = $1
    `;
    const params = [tenant.id];
    
    if (search) {
      query += ` AND (phone_number ILIKE $2 OR customer_concern ILIKE $2)`;
      params.push(`%${search}%`);
    }
    
    query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(parseInt(limit), parseInt(offset));
    
    const calls = await pool.query(query, params);
    
    const total = await pool.query(
      'SELECT COUNT(*) FROM call_logs WHERE tenant_id = $1',
      [tenant.id]
    );
    
    res.json({
      calls: calls.rows,
      total: parseInt(total.rows[0].count),
      has_more: parseInt(offset) + calls.rows.length < parseInt(total.rows[0].count)
    });
  } catch (err) {
    console.error('Dashboard calls error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Get full details of a single call (transcript + analysis)
app.get('/api/dashboard/calls/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const callResult = await pool.query('SELECT * FROM call_logs WHERE id = $1', [id]);
    if (callResult.rows.length === 0) {
      return res.status(404).json({ error: 'Call not found' });
    }
    
    const transcript = await pool.query(
      'SELECT * FROM transcript_turns WHERE call_log_id = $1 ORDER BY turn_number',
      [id]
    );
    
    res.json({
      call: callResult.rows[0],
      transcript: transcript.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get prompt versions (for dashboard prompt management)
app.get('/api/dashboard/prompts', async (req, res) => {
  try {
    const tenantResult = await pool.query('SELECT id, system_prompt FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    
    const prompts = await pool.query(
      `SELECT id, version, prompt_text, performance_score, active, created_at
       FROM prompt_versions 
       WHERE tenant_id = $1 
       ORDER BY version DESC`,
      [tenant.id]
    );
    
    res.json({
      current_prompt: tenant.system_prompt,
      versions: prompts.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update system prompt manually
app.post('/api/dashboard/update-prompt', async (req, res) => {
  try {
    const { prompt_text } = req.body;
    
    if (!prompt_text || prompt_text.length < 50) {
      return res.status(400).json({ error: 'Prompt must be at least 50 characters' });
    }
    
    const tenantResult = await pool.query('SELECT id FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    
    // Save as new version
    const versionResult = await pool.query(
      `SELECT COALESCE(MAX(version), 0) + 1 as next_version FROM prompt_versions WHERE tenant_id = $1`,
      [tenant.id]
    );
    const nextVersion = versionResult.rows[0].next_version;
    
    // Deactivate all old versions
    await pool.query('UPDATE prompt_versions SET active = FALSE WHERE tenant_id = $1', [tenant.id]);
    
    // Save and activate new version
    await pool.query(
      `INSERT INTO prompt_versions (tenant_id, prompt_text, version, active)
       VALUES ($1, $2, $3, TRUE)`,
      [tenant.id, prompt_text, nextVersion]
    );
    
    // Update tenant
    await pool.query(
      'UPDATE tenants SET system_prompt = $1, updated_at = NOW() WHERE id = $2',
      [prompt_text, tenant.id]
    );
    
    res.json({ success: true, version: nextVersion });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: Get learning insights (what's working, what's not)
app.get('/api/learning/insights', async (req, res) => {
  try {
    // Get aggregate stats
    const stats = await pool.query(`
      SELECT 
        COUNT(*) as total_calls,
        COUNT(*) FILTER (WHERE outcome = 'appointment_booked') as appointments,
        AVG(call_quality_score) as avg_quality,
        AVG(CASE 
          WHEN sentiment = 'positive' THEN 1 
          WHEN sentiment = 'neutral' THEN 0 
          ELSE -1 END) as sentiment_score
      FROM call_logs 
      WHERE created_at > NOW() - INTERVAL '30 days'
    `);
    
    // Get worst-performing calls (for learning)
    const worstCalls = await pool.query(`
      SELECT id, customer_concern, call_quality_score, outcome, created_at
      FROM call_logs 
      WHERE call_quality_score IS NOT NULL 
      ORDER BY call_quality_score ASC 
      LIMIT 5
    `);
    
    // Get best-performing calls (to learn from successes)
    const bestCalls = await pool.query(`
      SELECT id, customer_concern, call_quality_score, outcome, created_at
      FROM call_logs 
      WHERE call_quality_score IS NOT NULL 
      ORDER BY call_quality_score DESC 
      LIMIT 5
    `);
    
    res.json({
      stats: stats.rows[0],
      worst_calls: worstCalls.rows,
      best_calls: bestCalls.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: Generate improved system prompt based on failed calls
app.post('/api/learning/improve-prompt', async (req, res) => {
  try {
    // Get current active prompt
    const tenantResult = await pool.query('SELECT * FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    const currentPrompt = tenant.system_prompt;
    
    // Get worst 10 calls and their transcripts
    const worstCalls = await pool.query(`
      SELECT cl.id, cl.customer_concern, cl.outcome, cl.call_quality_score, cl.transcript
      FROM call_logs cl
      WHERE cl.call_quality_score IS NOT NULL AND cl.call_quality_score < 6
      ORDER BY cl.call_quality_score ASC 
      LIMIT 10
    `);
    
    if (worstCalls.rows.length < 3) {
      return res.json({ 
        success: false, 
        message: 'Need at least 3 low-quality calls to improve. Currently have ' + worstCalls.rows.length 
      });
    }
    
    // Build the improvement prompt
    const failedConversations = worstCalls.rows.map((c, i) => 
      `--- FAILED CALL ${i+1} (Quality: ${c.call_quality_score}/10, Outcome: ${c.outcome}) ---\nCustomer wanted: ${c.customer_concern}\nConversation:\n${c.transcript || 'N/A'}\n`
    ).join('\n');
    
    const improvementPrompt = `You are an AI prompt engineer. Your job is to improve the system prompt of a dental clinic AI receptionist named Zara.

CURRENT SYSTEM PROMPT:
${currentPrompt}

PROBLEMS: Below are ${worstCalls.rows.length} calls that scored poorly. Analyze them and create an IMPROVED system prompt that fixes these issues.

${failedConversations}

Return ONLY the new improved system prompt (no explanation, no preamble). It should:
1. Keep Zara's warm professional tone
2. Add specific instructions to fix the issues seen in failed calls
3. Stay under 500 words
4. Be in plain text (no markdown, no special characters)`;

    const completion = await groq.chat.completions.create({
      messages: [{ role: 'user', content: improvementPrompt }],
      model: 'llama-3.3-70b-versatile',
      temperature: 0.7,
      max_tokens: 800
    });
    
    const newPrompt = completion.choices[0].message.content.trim();
    
    // Save as new version (don't activate yet — let admin review)
    const versionResult = await pool.query(
      `SELECT COALESCE(MAX(version), 0) + 1 as next_version FROM prompt_versions WHERE tenant_id = $1`,
      [tenant.id]
    );
    const nextVersion = versionResult.rows[0].next_version;
    
    await pool.query(
      `INSERT INTO prompt_versions (tenant_id, prompt_text, version, active)
       VALUES ($1, $2, $3, FALSE)`,
      [tenant.id, newPrompt, nextVersion]
    );
    
    res.json({
      success: true,
      current_prompt: currentPrompt,
      improved_prompt: newPrompt,
      new_version: nextVersion,
      based_on_failed_calls: worstCalls.rows.length,
      message: 'New prompt saved as version ' + nextVersion + '. Use /api/learning/activate-prompt/' + nextVersion + ' to activate it.'
    });
  } catch (err) {
    console.error('Prompt improvement error:', err);
    res.status(500).json({ error: err.message });
  }
});

// API: Activate a specific prompt version
app.post('/api/learning/activate-prompt/:version', async (req, res) => {
  try {
    const { version } = req.params;
    const tenantResult = await pool.query('SELECT id FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    
    // Get the prompt to activate
    const promptResult = await pool.query(
      'SELECT * FROM prompt_versions WHERE tenant_id = $1 AND version = $2',
      [tenant.id, version]
    );
    
    if (promptResult.rows.length === 0) {
      return res.status(404).json({ error: 'Version not found' });
    }
    
    // Deactivate all other versions
    await pool.query('UPDATE prompt_versions SET active = FALSE WHERE tenant_id = $1', [tenant.id]);
    
    // Activate this version
    await pool.query(
      'UPDATE prompt_versions SET active = TRUE WHERE tenant_id = $1 AND version = $2',
      [tenant.id, version]
    );
    
    // Update tenant's main system_prompt
    await pool.query(
      'UPDATE tenants SET system_prompt = $1, updated_at = NOW() WHERE id = $2',
      [promptResult.rows[0].prompt_text, tenant.id]
    );
    
    res.json({ 
      success: true, 
      message: `Prompt version ${version} is now active`,
      prompt: promptResult.rows[0].prompt_text 
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: List all prompt versions
app.get('/api/learning/prompts', async (req, res) => {
  try {
    const tenantResult = await pool.query('SELECT id FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    
    const prompts = await pool.query(
      `SELECT version, active, created_at, LEFT(prompt_text, 200) as preview
       FROM prompt_versions WHERE tenant_id = $1 ORDER BY version DESC`,
      [tenant.id]
    );
    
    res.json({ prompts: prompts.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Auto-analyze calls when they complete (modify your /voice/process route)
// We'll add this in the next step

// ============================================================
// API: GET ALL CALL LOGS (for dashboard)
// ============================================================
app.get('/api/calls', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM call_logs ORDER BY created_at DESC LIMIT 100`
    );
    res.json({ calls: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// AUTOMATIC DAILY LEARNING — Runs every day at 6 AM (Pakistan Time)
// ============================================================

// Function that runs the full daily learning cycle
async function runDailyLearning() {
  console.log('🧠 ========================================');
  console.log('🧠 DAILY LEARNING ENGINE STARTED');
  console.log('🧠 Time:', new Date().toISOString());
  console.log('🧠 ========================================');
  
  try {
    // Step 1: Analyze all unanalyzed calls
    console.log('📊 Step 1: Finding unanalyzed calls...');
    const unanalyzed = await pool.query(
      `SELECT id FROM call_logs WHERE call_quality_score IS NULL AND status = 'completed'`
    );
    console.log(`📊 Found ${unanalyzed.rows.length} calls to analyze`);
    
    let analyzedCount = 0;
    for (const row of unanalyzed.rows) {
      const result = await analyzeCall(row.id);
      if (result) analyzedCount++;
      // 1 second delay between analyses to respect rate limits
      await new Promise(r => setTimeout(r, 1000));
    }
    console.log(`✅ Analyzed ${analyzedCount} calls`);
    
    // Step 2: Calculate daily metrics
    console.log('📈 Step 2: Calculating daily metrics...');
    const tenantResult = await pool.query('SELECT id FROM tenants LIMIT 1');
    if (tenantResult.rows.length === 0) {
      console.log('⚠️ No tenants found. Skipping metrics.');
      return;
    }
    const tenant = tenantResult.rows[0];
    
    const metrics = await pool.query(`
      SELECT 
        COUNT(*) as total_calls,
        COUNT(*) FILTER (WHERE outcome = 'appointment_booked') as appointments,
        AVG(duration_seconds)::INT as avg_duration,
        AVG(call_quality_score) as avg_quality
      FROM call_logs 
      WHERE tenant_id = $1 AND created_at::date = CURRENT_DATE - INTERVAL '1 day'
    `, [tenant.id]);
    
    const m = metrics.rows[0];
    
    if (parseInt(m.total_calls) > 0) {
      await pool.query(`
        INSERT INTO metrics (tenant_id, metric_date, total_calls, successful_calls, appointments_booked, avg_call_duration_seconds, avg_quality_score)
        VALUES ($1, CURRENT_DATE - INTERVAL '1 day', $2, $3, $4, $5, $6)
        ON CONFLICT (tenant_id, metric_date) DO UPDATE SET
          total_calls = EXCLUDED.total_calls,
          successful_calls = EXCLUDED.successful_calls,
          appointments_booked = EXCLUDED.appointments_booked,
          avg_call_duration_seconds = EXCLUDED.avg_call_duration_seconds,
          avg_quality_score = EXCLUDED.avg_quality_score
      `, [tenant.id, m.total_calls, m.appointments, m.appointments, m.avg_duration, m.avg_quality]);
      
      console.log(`✅ Saved metrics: ${m.total_calls} calls, ${m.appointments} appointments, ${m.avg_quality}/10 quality`);
    } else {
      console.log('ℹ️ No calls yesterday, skipping metrics');
    }
    
    // Step 3: Check if quality is dropping and improve prompt
    console.log('🎯 Step 3: Checking if prompt needs improvement...');
    const lowQualityCheck = await pool.query(`
      SELECT 
        COUNT(*) as bad_calls,
        AVG(call_quality_score) as avg_quality
      FROM call_logs 
      WHERE tenant_id = $1 
        AND call_quality_score IS NOT NULL 
        AND call_quality_score < 6
        AND created_at > NOW() - INTERVAL '7 days'
    `, [tenant.id]);
    
    const badCount = parseInt(lowQualityCheck.rows[0].bad_calls);
    const avgQuality = parseFloat(lowQualityCheck.rows[0].avg_quality) || 0;
    
    console.log(`📊 Past 7 days: ${badCount} low-quality calls, ${avgQuality.toFixed(1)}/10 avg`);
    
    // Only improve if we have at least 3 bad calls AND quality is below 7
    if (badCount >= 3 && avgQuality < 7) {
      console.log('🔧 Quality dropping! Generating improved prompt...');
      
      // Get worst calls
      const worstCalls = await pool.query(`
        SELECT id, customer_concern, outcome, call_quality_score, transcript
        FROM call_logs 
        WHERE tenant_id = $1 AND call_quality_score < 6
        ORDER BY call_quality_score ASC 
        LIMIT 10
      `, [tenant.id]);
      
      const currentTenant = await pool.query('SELECT * FROM tenants WHERE id = $1', [tenant.id]);
      const currentPrompt = currentTenant.rows[0].system_prompt;
      
      const failedConversations = worstCalls.rows.map((c, i) => 
        `--- FAILED CALL ${i+1} (Quality: ${c.call_quality_score}/10) ---\nCustomer wanted: ${c.customer_concern || 'unclear'}\nConversation:\n${c.transcript || 'N/A'}\n`
      ).join('\n');
      
      const improvementPrompt = `You are improving a dental AI receptionist's system prompt based on failed calls.

CURRENT PROMPT:
${currentPrompt}

FAILED CALLS (low quality scores):
${failedConversations}

Generate an IMPROVED system prompt that fixes the specific issues you see. Keep the warm professional tone, stay under 500 words, plain text only. Return ONLY the new prompt with no preamble.`;
      
      const completion = await groq.chat.completions.create({
        messages: [{ role: 'user', content: improvementPrompt }],
        model: 'llama-3.3-70b-versatile',
        temperature: 0.7,
        max_tokens: 800
      });
      
      const newPrompt = completion.choices[0].message.content.trim();
      
      // Get next version number
      const versionResult = await pool.query(
        `SELECT COALESCE(MAX(version), 0) + 1 as next_version FROM prompt_versions WHERE tenant_id = $1`,
        [tenant.id]
      );
      const nextVersion = versionResult.rows[0].next_version;
      
      // Save as new version (NOT activated yet — safety check)
      await pool.query(
        `INSERT INTO prompt_versions (tenant_id, prompt_text, version, active)
         VALUES ($1, $2, $3, FALSE)`,
        [tenant.id, newPrompt, nextVersion]
      );
      
      console.log(`✅ Saved improved prompt as version ${nextVersion} (not yet active)`);
      console.log('ℹ️ Review at /api/learning/prompts then activate at /api/learning/activate-prompt/' + nextVersion);
    } else {
      console.log('✅ Quality is good, no prompt changes needed');
    }
    
    console.log('🧠 ========================================');
    console.log('🧠 DAILY LEARNING COMPLETE');
    console.log('🧠 ========================================');
    
  } catch (err) {
    console.error('❌ Daily learning error:', err);
  }
}

// Schedule daily learning at 6 AM Pakistan Time (which is 1 AM UTC)
cron.schedule('0 1 * * *', () => {
  console.log('⏰ Cron triggered: Starting daily learning...');
  runDailyLearning();
}, {
  timezone: 'UTC'
});

console.log('⏰ Daily learning scheduler activated (runs every day at 6 AM Pakistan Time)');

// API: Manually trigger the daily learning (for testing)
app.post('/api/learning/run-now', async (req, res) => {
  console.log('🔧 Manual learning triggered via API');
  runDailyLearning(); // Don't await — run in background
  res.json({ 
    success: true, 
    message: 'Daily learning started in background. Check Railway logs to see progress.' 
  });
});

// ============================================================
// START SERVER
// ============================================================

// ============================================================
// GOOGLE CALENDAR INTEGRATION
// ============================================================

let calendarClient = null;

// Initialize Google Calendar client
function initializeCalendar() {
  try {
    if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON || !process.env.GOOGLE_CALENDAR_ID) {
      console.log('⚠️  Google Calendar not configured (missing env vars)');
      return null;
    }
    
    const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/calendar']
    });
    
    calendarClient = google.calendar({ version: 'v3', auth });
    console.log('✅ Google Calendar initialized');
    return calendarClient;
  } catch (err) {
    console.error('❌ Google Calendar initialization error:', err.message);
    return null;
  }
}

// Initialize on startup
initializeCalendar();

// Get available slots for a date
async function getAvailableSlots(date, durationMinutes = 30) {
  if (!calendarClient) return [];
  
  try {
    const startOfDay = new Date(date);
    startOfDay.setHours(10, 0, 0, 0); // Clinic opens 10 AM
    
    const endOfDay = new Date(date);
    endOfDay.setHours(20, 0, 0, 0); // Clinic closes 8 PM
    
    // Get existing events
    const events = await calendarClient.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      timeMin: startOfDay.toISOString(),
      timeMax: endOfDay.toISOString(),
      singleEvents: true,
      orderBy: 'startTime'
    });
    
    const busySlots = events.data.items.map(e => ({
      start: new Date(e.start.dateTime || e.start.date),
      end: new Date(e.end.dateTime || e.end.date)
    }));
    
    // Generate available slots
    const slots = [];
    let current = new Date(startOfDay);
    while (current < endOfDay) {
      const slotEnd = new Date(current.getTime() + durationMinutes * 60000);
      const isFree = !busySlots.some(busy => 
        (current >= busy.start && current < busy.end) ||
        (slotEnd > busy.start && slotEnd <= busy.end) ||
        (current <= busy.start && slotEnd >= busy.end)
      );
      
      if (isFree) {
        slots.push({
          start: current.toISOString(),
          end: slotEnd.toISOString(),
          display: current.toLocaleTimeString('en-US', { 
            hour: 'numeric', 
            minute: '2-digit',
            hour12: true,
            timeZone: 'Asia/Karachi'
          })
        });
      }
      current = new Date(current.getTime() + 30 * 60000); // 30-min intervals
    }
    
    return slots;
  } catch (err) {
    console.error('Error getting available slots:', err);
    return [];
  }
}

// Create a calendar appointment
async function createAppointment({
  patientName,
  patientPhone,
  concern,
  doctorName,
  startTime,
  durationMinutes = 30
}) {
  if (!calendarClient) {
    console.log('⚠️ Calendar not initialized');
    return null;
  }
  
  try {
    const start = new Date(startTime);
    const end = new Date(start.getTime() + durationMinutes * 60000);
    
    const event = {
      summary: `${patientName} - ${concern || 'Dental Appointment'}`,
      description: `
Patient: ${patientName}
Phone: ${patientPhone || 'Not provided'}
Concern: ${concern || 'Not specified'}
Doctor: ${doctorName || 'To be assigned'}
Booked by: AI Receptionist (Zara)
      `.trim(),
      start: {
        dateTime: start.toISOString(),
        timeZone: 'Asia/Karachi'
      },
      end: {
        dateTime: end.toISOString(),
        timeZone: 'Asia/Karachi'
      },
      reminders: {
        useDefault: false,
        overrides: [
          { method: 'popup', minutes: 60 },
          { method: 'popup', minutes: 1440 } // 24 hours
        ]
      }
    };
    
    const result = await calendarClient.events.insert({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      resource: event
    });
    
    console.log('📅 Appointment created:', result.data.htmlLink);
    return {
      success: true,
      eventId: result.data.id,
      eventLink: result.data.htmlLink,
      startTime: start.toISOString()
    };
  } catch (err) {
    console.error('Error creating appointment:', err);
    return { success: false, error: err.message };
  }
}

// API: Get available slots for a date
app.get('/api/calendar/available-slots', async (req, res) => {
  try {
    const { date, duration } = req.query;
    const targetDate = date ? new Date(date) : new Date();
    const slots = await getAvailableSlots(targetDate, parseInt(duration) || 30);
    res.json({ date: targetDate.toISOString().split('T')[0], slots });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: Create appointment manually (for testing or dashboard)
app.post('/api/calendar/book', async (req, res) => {
  try {
    const result = await createAppointment(req.body);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: Get all upcoming appointments
app.get('/api/calendar/upcoming', async (req, res) => {
  if (!calendarClient) {
    return res.json({ appointments: [], message: 'Calendar not configured' });
  }
  
  try {
    const events = await calendarClient.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      timeMin: new Date().toISOString(),
      maxResults: 20,
      singleEvents: true,
      orderBy: 'startTime'
    });
    
    res.json({
      appointments: events.data.items.map(e => ({
        id: e.id,
        title: e.summary,
        description: e.description,
        start: e.start.dateTime || e.start.date,
        end: e.end.dateTime || e.end.date,
        link: e.htmlLink
      }))
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🎙️ Voice AI Server running on port ${PORT}`);
  console.log(`🌐 Server is listening on 0.0.0.0:${PORT}`);
});