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

const app = express();
app.use(cors());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());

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
    
    const messages = [
      { role: 'system', content: tenant.system_prompt },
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
// START SERVER
// ============================================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🎙️ Voice AI Server running on port ${PORT}`);
  console.log(`🌐 Server is listening on 0.0.0.0:${PORT}`);
});